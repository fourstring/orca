#!/usr/bin/env node
/**
 * Standalone, zero-dependency ACP JSON-RPC 2.0 stdio stub compatible with Orca's `opencode2` launch pipeline.
 *
 * Launch via `settings.agentCmdOverrides.opencode2`: `"<node>" "<abs>/acp-stub-bin.mjs"`.
 *
 * Supported CLI arguments:
 * - `--version` | `-v` | `-V` | `version`: prints version (default `2.1.0` >= `2.0.14`) and exits 0.
 * - `acp` (plus arbitrary flags such as `--cwd`, `--model`, `--session-dir`, `--plugin-dir`): runs stdio ACP server.
 *
 * Environment variables:
 * - `ORCA_ACP_STUB_LOG_FILE`: append-only JSONL ledger of spawns, RPC calls, prompts, approvals, forks, and cancels.
 * - `ORCA_ACP_STUB_STATE_FILE`: optional JSON state file shared across processes (for cross-process `session/fork` & `session/load`).
 * - `ORCA_ACP_STUB_BLOCK_READY_FILE`: optional file written atomically once a `[STUB_BLOCK]` turn emits its initial streaming chunk.
 * - `ORCA_ACP_STUB_OPENCODE_DB` / `OPENCODE_DB` / `ORCA_ACP_STUB_SYNC_OPENCODE_DB=1`: optional isolated OpenCode 2 SQLite DB path for `readOpenCode2ForkCoverage`.
 * - `ORCA_ACP_STUB_VERSION`: optional version string override (default `2.1.0`).
 * - `ORCA_ACP_STUB_DEFAULT_BLOCK_MS`: optional safety duration cap for `[STUB_BLOCK]` without `<ms>` (default `120000`).
 *
 * Deterministic prompt trigger tokens:
 * - `[STUB_APPROVAL]`: emits `tool_call` + sends `session/request_permission` (`once`/`always`/`reject`), waits for client reply or `session/cancel`, then emits `tool_call_update` + final reply.
 * - `[STUB_BLOCK]` or `[STUB_BLOCK:<ms>]`: streams an initial chunk, writes `ORCA_ACP_STUB_BLOCK_READY_FILE`, and holds the turn open until `session/cancel`, timeout, or process kill.
 * - Default: streams a deterministic two-chunk reply summarizing sessionId, turn index, inline-chat context presence, file/range, selection preview, and user text.
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import {
  readOpenCode2SessionHistory,
  resolveStubOpenCodeDbPath,
  syncOpenCode2SessionCreated,
  syncOpenCode2SessionDeleted,
  syncOpenCode2SessionForked
} from './acp-stub-opencode-sqlite.mjs'
import { createStubSessionStore } from './acp-stub-session-store.mjs'
import { createStubTurnExecutor, MAX_TIMEOUT_MS } from './acp-stub-turn-executor.mjs'

const VERSION = process.env.ORCA_ACP_STUB_VERSION?.trim() || '2.1.0'
const parsedDefaultBlockMs = Number.parseInt(
  process.env.ORCA_ACP_STUB_DEFAULT_BLOCK_MS ?? '120000',
  10
)
const DEFAULT_BLOCK_MS = Math.min(
  MAX_TIMEOUT_MS,
  Math.max(1, Number.isFinite(parsedDefaultBlockMs) ? parsedDefaultBlockMs : 120_000)
)

const argv = process.argv.slice(2)
const logFile = process.env.ORCA_ACP_STUB_LOG_FILE?.trim() || null
const stateFile = process.env.ORCA_ACP_STUB_STATE_FILE?.trim() || null
const blockReadyFile = process.env.ORCA_ACP_STUB_BLOCK_READY_FILE?.trim() || null
const opencodeDbPath = resolveStubOpenCodeDbPath(process.env)

function parseFlagValue(args, name) {
  const prefixed = args.find((arg) => arg.startsWith(`${name}=`))
  if (prefixed) {
    return prefixed.slice(name.length + 1)
  }
  const index = args.indexOf(name)
  return index !== -1 && index + 1 < args.length ? args[index + 1] : undefined
}

const cliCwd = parseFlagValue(argv, '--cwd')
const cliModel = parseFlagValue(argv, '--model')

const store = createStubSessionStore({
  version: VERSION,
  defaultCwd: cliCwd,
  defaultModelId: cliModel,
  logFile,
  stateFile
})

if (
  argv.includes('--version') ||
  argv.includes('-v') ||
  argv.includes('-V') ||
  argv[0] === 'version'
) {
  store.appendLedger({ event: 'version_probe', argv, version: VERSION })
  process.stdout.write(`${VERSION}\n`)
  process.exit(0)
}

store.appendLedger({
  event: 'spawn',
  argv,
  cwd: process.cwd(),
  cliCwd: cliCwd ?? null,
  cliModel: cliModel ?? null,
  orcaSessionId: process.env.ORCA_AGENT_SESSION_ID ?? null,
  opencodeConfigDir: process.env.OPENCODE_CONFIG_DIR ?? null,
  opencodeConfigAgentsMdExists: process.env.OPENCODE_CONFIG_DIR
    ? existsSync(join(process.env.OPENCODE_CONFIG_DIR, 'AGENTS.md'))
    : false,
  opencodeDbPath: opencodeDbPath ?? null
})

let nextServerRequestId = 1
let shuttingDown = false

/** @type {Map<string, { cancel: (reason: string) => void }>} */
const activeTurns = new Map()
/** @type {Map<number | string, { resolve: (result: unknown) => void; reject: (error: Error) => void }>} */
const pendingClientRequests = new Map()
/** @type {Set<ReturnType<typeof setTimeout>>} */
const activeTimers = new Set()

function sendFrame(frame) {
  if (shuttingDown || process.stdout.destroyed || !process.stdout.writable) {
    return
  }
  try {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`)
  } catch {
    shutdown(0)
  }
}

const sendResult = (id, result) => sendFrame({ id, result })
const sendError = (id, code, message, data) =>
  sendFrame({ id, error: { code, message, ...(data === undefined ? {} : { data }) } })
const sendSessionUpdate = (sessionId, update) =>
  sendFrame({ method: 'session/update', params: { sessionId, update } })

function sendClientRequest(method, params) {
  const id = nextServerRequestId++
  const promise = new Promise((resolve, reject) => {
    pendingClientRequests.set(id, { resolve, reject })
    sendFrame({ id, method, params })
  })
  return { id, promise }
}

function trackTimer(fn, ms) {
  const timer = setTimeout(() => {
    activeTimers.delete(timer)
    fn()
  }, ms)
  activeTimers.add(timer)
  return timer
}

function clearTrackedTimer(timer) {
  if (timer) {
    clearTimeout(timer)
    activeTimers.delete(timer)
  }
}

const turnExecutor = createStubTurnExecutor({
  store,
  opencodeDbPath,
  blockReadyFile,
  defaultBlockMs: DEFAULT_BLOCK_MS,
  activeTurns,
  pendingClientRequests,
  sendResult,
  sendError,
  sendSessionUpdate,
  sendClientRequest,
  trackTimer,
  clearTrackedTimer
})

async function handleSessionNew(frame) {
  const params = frame.params ?? {}
  const sessionId = store.mintSessionId('ses_stub')
  const session = store.createSessionRecord({
    sessionId,
    cwd: typeof params.cwd === 'string' ? params.cwd : undefined
  })
  store.sessions.set(sessionId, session)
  store.persistSession(sessionId)
  await syncOpenCode2SessionCreated(opencodeDbPath, session).catch(() => undefined)
  store.appendLedger({ event: 'session_new', sessionId, cwd: session.cwd })
  sendResult(frame.id, store.buildSessionPayload(session, true))
}

async function hydrateSessionFromOpenCodeDbIfEmpty(session) {
  if (!opencodeDbPath || session.history.length > 0) {
    return
  }
  const fromDb = await readOpenCode2SessionHistory(opencodeDbPath, session.sessionId).catch(
    () => null
  )
  if (!fromDb) {
    return
  }
  if (fromDb.cwd) {
    session.cwd = fromDb.cwd
  }
  if (fromDb.parentSessionId && !session.parentSessionId) {
    session.parentSessionId = fromDb.parentSessionId
  }
  if (fromDb.forkedFromSessionId && !session.forkedFromSessionId) {
    session.forkedFromSessionId = fromDb.forkedFromSessionId
  }
  if (fromDb.history.length > 0) {
    session.history = fromDb.history
    session.turnCount = fromDb.history.length
  }
}

async function handleSessionLoadOrResume(frame, replayHistory) {
  const params = frame.params ?? {}
  const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
  if (!sessionId) {
    sendError(frame.id, -32602, `${frame.method} requires sessionId`)
    return
  }
  const session = store.ensureSession(
    sessionId,
    typeof params.cwd === 'string' ? params.cwd : undefined
  )
  await hydrateSessionFromOpenCodeDbIfEmpty(session)
  if (typeof params.cwd === 'string' && params.cwd) {
    session.cwd = params.cwd
  }
  if (replayHistory && Array.isArray(session.history)) {
    for (const entry of session.history) {
      sendSessionUpdate(session.sessionId, {
        sessionUpdate: 'user_message_chunk',
        messageId: entry.userMessageId,
        content: { type: 'text', text: entry.userText }
      })
      if (entry.assistantText) {
        sendSessionUpdate(session.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          messageId: entry.assistantMessageId,
          content: { type: 'text', text: entry.assistantText }
        })
      }
    }
  }
  store.appendLedger({
    event: replayHistory ? 'session_load' : 'session_resume',
    sessionId: session.sessionId,
    replayedTurns: replayHistory ? session.history.length : 0
  })
  sendResult(frame.id, store.buildSessionPayload(session, false))
}

async function handleSessionFork(frame) {
  const params = frame.params ?? {}
  const sourceSessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
  if (!sourceSessionId) {
    sendError(frame.id, -32602, 'session/fork requires sessionId')
    return
  }
  store.hydrateFromDisk()
  const sourceSession = store.ensureSession(
    sourceSessionId,
    typeof params.cwd === 'string' ? params.cwd : undefined
  )
  await hydrateSessionFromOpenCodeDbIfEmpty(sourceSession)
  const forkedSessionId = store.mintSessionId('ses_fork')
  const forkPrefix = `msg_fork${store.shortToken()}`
  let seq = 0
  const clonedHistory = sourceSession.history.map((entry) => {
    seq += 1
    const userMessageId = `${forkPrefix}_${seq}`
    let assistantMessageId = null
    if (entry.assistantMessageId) {
      seq += 1
      assistantMessageId = `${forkPrefix}_${seq}`
    }
    let idleMessageId = null
    if (entry.idleMessageId) {
      seq += 1
      idleMessageId = `${forkPrefix}_${seq}`
    }
    return { ...entry, userMessageId, assistantMessageId, idleMessageId }
  })

  const forkedSession = store.createSessionRecord({
    sessionId: forkedSessionId,
    cwd: typeof params.cwd === 'string' && params.cwd ? params.cwd : sourceSession.cwd,
    modelId: sourceSession.modelId,
    modeId: sourceSession.modeId,
    parentSessionId: sourceSessionId,
    forkedFromSessionId: sourceSessionId,
    history: clonedHistory
  })
  store.sessions.set(forkedSessionId, forkedSession)
  store.persistSession(forkedSessionId)
  const sqliteFork = await syncOpenCode2SessionForked(
    opencodeDbPath,
    sourceSession,
    forkedSession,
    forkPrefix
  ).catch(() => null)
  const copiedTurns = Math.max(clonedHistory.length, sqliteFork?.copiedUserMessageIds.length ?? 0)
  store.appendLedger({
    event: 'session_fork',
    sourceSessionId,
    forkedSessionId,
    copiedTurns,
    cwd: forkedSession.cwd
  })
  sendResult(frame.id, store.buildSessionPayload(forkedSession, true))
}

function handleSetConfigOption(frame) {
  const params = frame.params ?? {}
  const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
  if (!sessionId) {
    sendError(frame.id, -32602, `${frame.method} requires sessionId`)
    return
  }
  const session = store.ensureSession(sessionId)
  const configId = typeof params.configId === 'string' ? params.configId : ''
  if (configId === 'model' && typeof params.value === 'string') {
    session.modelId = params.value
  } else if (configId === 'mode' && typeof params.value === 'string') {
    session.modeId = params.value
  } else if (configId) {
    session.customConfig[configId] = params.value
  }
  store.persistSession(sessionId)
  sendResult(frame.id, { configOptions: store.buildConfigOptions(session) })
}

function handleSetModel(frame) {
  const params = frame.params ?? {}
  const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
  if (!sessionId) {
    sendError(frame.id, -32602, `${frame.method} requires sessionId`)
    return
  }
  const session = store.ensureSession(sessionId)
  if (typeof params.modelId === 'string' && params.modelId) {
    session.modelId = params.modelId
    store.persistSession(sessionId)
  }
  sendResult(frame.id, {})
}

function handleSetMode(frame) {
  const params = frame.params ?? {}
  const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
  if (!sessionId) {
    sendError(frame.id, -32602, `${frame.method} requires sessionId`)
    return
  }
  const session = store.ensureSession(sessionId)
  if (typeof params.modeId === 'string' && params.modeId) {
    session.modeId = params.modeId
    store.persistSession(sessionId)
  }
  sendResult(frame.id, {})
}

async function handleSessionDelete(frame) {
  const params = frame.params ?? {}
  const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
  if (!sessionId) {
    sendError(frame.id, -32602, `${frame.method} requires sessionId`)
    return
  }
  store.markSessionDeleted(sessionId)
  activeTurns.get(sessionId)?.cancel('deleted')
  await syncOpenCode2SessionDeleted(opencodeDbPath, sessionId).catch(() => undefined)
  store.appendLedger({ event: 'session_delete', sessionId })
  sendResult(frame.id, {})
}

function handleSessionClose(frame) {
  const params = frame.params ?? {}
  const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
  activeTurns.get(sessionId)?.cancel('closed')
  store.appendLedger({ event: 'session_close', sessionId })
  sendResult(frame.id, {})
}

function handleSessionList(frame) {
  store.hydrateFromDisk()
  const listed = [...store.sessions.values()].map((session) => ({
    sessionId: session.sessionId,
    cwd: session.cwd,
    title: session.title ?? 'Stub session',
    updatedAt: new Date(session.updatedAt).toISOString()
  }))
  sendResult(frame.id, { sessions: listed })
}

function handleSessionCancel(params) {
  const sessionId = typeof params?.sessionId === 'string' ? params.sessionId : ''
  const active = activeTurns.get(sessionId)
  store.appendLedger({ event: 'session_cancel', sessionId, hadActiveTurn: Boolean(active) })
  active?.cancel('session/cancel')
}

async function dispatchFrame(frame) {
  if (!frame || typeof frame !== 'object') {
    return
  }
  if (frame.method === undefined) {
    if (frame.id !== undefined && pendingClientRequests.has(frame.id)) {
      const waiter = pendingClientRequests.get(frame.id)
      pendingClientRequests.delete(frame.id)
      if (frame.error) {
        waiter.reject(new Error(frame.error.message ?? 'Client RPC error'))
      } else {
        waiter.resolve(frame.result)
      }
    }
    return
  }

  store.appendLedger({
    event: 'rpc_method',
    method: frame.method,
    id: frame.id ?? null,
    sessionId: typeof frame.params?.sessionId === 'string' ? frame.params.sessionId : null
  })

  switch (frame.method) {
    case 'initialize':
      sendResult(frame.id, {
        protocolVersion: 1,
        agentInfo: { name: 'OpenCode Stub', version: VERSION },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, embeddedContext: true },
          sessionCapabilities: { fork: {}, delete: {}, resume: {}, list: {}, close: {} }
        },
        authMethods: []
      })
      break
    case 'authenticate':
      sendResult(frame.id, {})
      break
    case 'session/new':
      await handleSessionNew(frame)
      break
    case 'session/load':
      await handleSessionLoadOrResume(frame, true)
      break
    case 'session/resume':
      await handleSessionLoadOrResume(frame, false)
      break
    case 'session/fork':
      await handleSessionFork(frame)
      break
    case 'session/prompt':
      await turnExecutor.handlePrompt(frame)
      break
    case 'session/cancel':
      handleSessionCancel(frame.params)
      break
    case '$/cancel_request':
      break
    case 'session/set_config_option':
      handleSetConfigOption(frame)
      break
    case 'session/set_model':
      handleSetModel(frame)
      break
    case 'session/set_mode':
      handleSetMode(frame)
      break
    case 'session/delete':
      await handleSessionDelete(frame)
      break
    case 'session/close':
      handleSessionClose(frame)
      break
    case 'session/list':
      handleSessionList(frame)
      break
    default:
      if (frame.id !== undefined) {
        sendError(frame.id, -32601, `Method not found: ${frame.method}`)
      }
  }
}

function shutdown(code = 0) {
  if (shuttingDown) {
    return
  }
  shuttingDown = true
  for (const timer of activeTimers) {
    clearTimeout(timer)
  }
  activeTimers.clear()
  for (const active of activeTurns.values()) {
    active.cancel('shutdown')
  }
  activeTurns.clear()
  for (const waiter of pendingClientRequests.values()) {
    waiter.reject(new Error('Stub shutting down'))
  }
  pendingClientRequests.clear()
  process.exit(code)
}

let lineBuffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  lineBuffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
  let newlineIndex
  while ((newlineIndex = lineBuffer.indexOf('\n')) !== -1) {
    const rawLine = lineBuffer.slice(0, newlineIndex).replace(/\r$/, '').trim()
    lineBuffer = lineBuffer.slice(newlineIndex + 1)
    if (!rawLine) {
      continue
    }
    let frame
    try {
      frame = JSON.parse(rawLine)
    } catch {
      continue
    }
    void dispatchFrame(frame).catch((error) => {
      if (frame?.id !== undefined) {
        sendError(frame.id, -32603, error instanceof Error ? error.message : String(error))
      }
    })
  }
})

process.stdin.on('end', () => shutdown(0))
process.stdin.on('close', () => shutdown(0))
process.stdin.on('error', () => shutdown(0))
process.stdout.on('error', () => shutdown(0))

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => shutdown(0))
}
if (process.platform !== 'win32') {
  process.on('SIGHUP', () => shutdown(0))
}
