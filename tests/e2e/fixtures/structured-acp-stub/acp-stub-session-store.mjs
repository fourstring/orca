import { randomBytes } from 'node:crypto'
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { dirname } from 'node:path'
import process from 'node:process'

export const DEFAULT_MODEL_ID = 'stub/inline-chat-default'
export const ALT_MODEL_ID = 'stub/inline-chat-alt'
export const DEFAULT_MODE_ID = 'build'

export const AVAILABLE_MODELS = [
  { id: DEFAULT_MODEL_ID, name: 'Stub Default' },
  { id: ALT_MODEL_ID, name: 'Stub Alt' }
]

export const AVAILABLE_MODES = [
  {
    id: 'build',
    name: 'Build',
    description: 'Default mode with approval-gated tools.'
  },
  {
    id: 'plan',
    name: 'Plan',
    description: 'Read-only exploration mode.'
  }
]

const LOCK_TIMEOUT_MS = 8_000
const STALE_LOCK_MS = 10_000
const RETRY_BACKOFF_MS = 5
const RENAME_MAX_ATTEMPTS = 8
const READ_MAX_ATTEMPTS = 6
const TRANSIENT_FS_CODES = new Set(['EBUSY', 'EPERM', 'EACCES'])

const syncWaitBuffer = new Int32Array(new SharedArrayBuffer(4))

function pauseSync(ms) {
  Atomics.wait(syncWaitBuffer, 0, 0, ms)
}

function safeUnlink(filePath) {
  try {
    unlinkSync(filePath)
  } catch {
    // Ignore ENOENT or already-removed temp/lock files.
  }
}

function acquireFileLock(lockPath) {
  mkdirSync(dirname(lockPath), { recursive: true })
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  while (true) {
    try {
      const fd = openSync(lockPath, 'wx')
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }))
      } finally {
        closeSync(fd)
      }
      return true
    } catch (error) {
      if (error?.code !== 'EEXIST' && !TRANSIENT_FS_CODES.has(error?.code)) {
        return false
      }
      try {
        const stats = statSync(lockPath)
        if (Date.now() - stats.mtimeMs > STALE_LOCK_MS) {
          safeUnlink(lockPath)
          continue
        }
      } catch {
        // Lock disappeared between openSync and statSync; retry immediately.
      }
      if (Date.now() >= deadline) {
        return false
      }
      pauseSync(RETRY_BACKOFF_MS)
    }
  }
}

function withFileLock(targetPath, fn) {
  const lockPath = `${targetPath}.lock`
  const acquired = acquireFileLock(lockPath)
  if (!acquired) {
    return false
  }
  try {
    fn()
    return true
  } finally {
    safeUnlink(lockPath)
  }
}

export function createStubSessionStore({
  version,
  defaultCwd,
  defaultModelId,
  logFile,
  stateFile
}) {
  let idSeq = 0
  let writeSeq = 0
  let logDirReady = false
  /** @type {Map<string, any>} */
  const sessions = new Map()
  /** @type {Set<string>} */
  const deletedSessions = new Set()

  function shortToken() {
    idSeq += 1
    return `${process.pid.toString(36)}${idSeq.toString(36)}${randomBytes(3).toString('hex')}`
  }

  function mintSessionId(prefix = 'ses_stub') {
    return `${prefix}_${shortToken()}`
  }

  // Original message IDs end in a letter so OpenCode 2's fork-coverage regex (`/^(msg_.+)_([0-9]+)$/`) only matches copied rows.
  function mintMessageId(suffixLetter) {
    return `msg_${shortToken()}${suffixLetter}`
  }

  function appendLedger(entry) {
    if (!logFile) {
      return
    }
    try {
      if (!logDirReady) {
        mkdirSync(dirname(logFile), { recursive: true })
        logDirReady = true
      }
      appendFileSync(logFile, `${JSON.stringify({ ts: Date.now(), pid: process.pid, ...entry })}\n`)
    } catch {
      // Ledger write failures must never break protocol stdio.
    }
  }

  function writeAtomicJson(filePath, payload) {
    if (!filePath) {
      return false
    }
    mkdirSync(dirname(filePath), { recursive: true })
    const content = JSON.stringify(payload)
    writeSeq += 1
    const tempPath = `${filePath}.${process.pid}.${writeSeq}.tmp`
    let renamed = false
    try {
      writeFileSync(tempPath, content)
      for (let attempt = 0; attempt < RENAME_MAX_ATTEMPTS; attempt += 1) {
        try {
          renameSync(tempPath, filePath)
          renamed = true
          return true
        } catch (error) {
          if (
            attempt + 1 < RENAME_MAX_ATTEMPTS &&
            (TRANSIENT_FS_CODES.has(error?.code) || error?.code === 'EEXIST')
          ) {
            pauseSync(RETRY_BACKOFF_MS * (attempt + 1))
            continue
          }
          break
        }
      }
      writeFileSync(filePath, content)
      return true
    } catch {
      return false
    } finally {
      if (!renamed) {
        safeUnlink(tempPath)
      }
    }
  }

  // Distinguish ENOENT from transient read/parse failures so persistSession never wipes existing state.
  function readStateSnapshot() {
    if (!stateFile) {
      return { status: 'missing', sessions: {} }
    }
    for (let attempt = 0; attempt < READ_MAX_ATTEMPTS; attempt += 1) {
      try {
        const raw = readFileSync(stateFile, 'utf8')
        const parsed = JSON.parse(raw)
        if (
          parsed &&
          typeof parsed === 'object' &&
          parsed.sessions &&
          typeof parsed.sessions === 'object'
        ) {
          return { status: 'ok', sessions: parsed.sessions }
        }
        return { status: 'error', sessions: {} }
      } catch (error) {
        if (error?.code === 'ENOENT') {
          return { status: 'missing', sessions: {} }
        }
        if (attempt + 1 < READ_MAX_ATTEMPTS) {
          pauseSync(RETRY_BACKOFF_MS * (attempt + 1))
          continue
        }
        return { status: 'error', sessions: {} }
      }
    }
    return { status: 'error', sessions: {} }
  }

  function hydrateFromDisk() {
    const snapshot = readStateSnapshot()
    if (snapshot.status !== 'ok') {
      return {}
    }
    for (const [id, record] of Object.entries(snapshot.sessions)) {
      if (!sessions.has(id) && !deletedSessions.has(id) && record && typeof record === 'object') {
        sessions.set(id, record)
      }
    }
    return snapshot.sessions
  }

  function persistSession(sessionId, deleted = false) {
    if (!stateFile) {
      return
    }
    try {
      withFileLock(stateFile, () => {
        const snapshot = readStateSnapshot()
        if (snapshot.status === 'error') {
          return
        }
        const merged = { ...snapshot.sessions }
        if (deleted) {
          delete merged[sessionId]
        } else {
          const session = sessions.get(sessionId)
          if (session) {
            merged[sessionId] = session
          }
        }
        writeAtomicJson(stateFile, { version: 1, sessions: merged })
      })
    } catch {
      // State persistence errors must not crash active sessions.
    }
  }

  function createSessionRecord({
    sessionId,
    cwd,
    modelId,
    modeId,
    parentSessionId = null,
    forkedFromSessionId = null,
    history = []
  }) {
    const now = Date.now()
    return {
      sessionId,
      cwd: cwd || defaultCwd || process.cwd(),
      modelId: modelId || defaultModelId || DEFAULT_MODEL_ID,
      modeId: modeId || DEFAULT_MODE_ID,
      customConfig: {},
      turnCount: history.length,
      parentSessionId,
      forkedFromSessionId,
      version,
      createdAt: now,
      updatedAt: now,
      history
    }
  }

  function ensureSession(sessionId, cwd) {
    deletedSessions.delete(sessionId)
    if (sessions.has(sessionId)) {
      return sessions.get(sessionId)
    }
    const snapshot = readStateSnapshot()
    if (snapshot.status === 'ok' && snapshot.sessions[sessionId]) {
      sessions.set(sessionId, snapshot.sessions[sessionId])
      return snapshot.sessions[sessionId]
    }
    const created = createSessionRecord({ sessionId, cwd })
    sessions.set(sessionId, created)
    return created
  }

  function markSessionDeleted(sessionId) {
    deletedSessions.add(sessionId)
    sessions.delete(sessionId)
    persistSession(sessionId, true)
  }

  function isSessionDeleted(sessionId) {
    return deletedSessions.has(sessionId) || !sessions.has(sessionId)
  }

  function buildConfigOptions(session) {
    const modelKnown = AVAILABLE_MODELS.some((model) => model.id === session.modelId)
    const modelChoices = modelKnown
      ? AVAILABLE_MODELS
      : [...AVAILABLE_MODELS, { id: session.modelId, name: session.modelId }]
    const modeKnown = AVAILABLE_MODES.some((mode) => mode.id === session.modeId)
    const modeChoices = modeKnown
      ? AVAILABLE_MODES
      : [...AVAILABLE_MODES, { id: session.modeId, name: session.modeId }]
    return [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: session.modelId,
        options: modelChoices.map((model) => ({ value: model.id, name: model.name }))
      },
      {
        id: 'mode',
        name: 'Session Mode',
        category: 'mode',
        type: 'select',
        currentValue: session.modeId,
        options: modeChoices.map((mode) => ({
          value: mode.id,
          name: mode.name,
          ...(mode.description ? { description: mode.description } : {})
        }))
      }
    ]
  }

  function buildModelsState(session) {
    const modelKnown = AVAILABLE_MODELS.some((model) => model.id === session.modelId)
    const modelChoices = modelKnown
      ? AVAILABLE_MODELS
      : [...AVAILABLE_MODELS, { id: session.modelId, name: session.modelId }]
    return {
      currentModelId: session.modelId,
      availableModels: modelChoices.map((model) => ({
        modelId: model.id,
        name: model.name
      }))
    }
  }

  function buildModesState(session) {
    return {
      currentModeId: session.modeId,
      availableModes: AVAILABLE_MODES.map((mode) => ({ ...mode }))
    }
  }

  function buildSessionPayload(session, includeSessionId = false) {
    return {
      ...(includeSessionId ? { sessionId: session.sessionId } : {}),
      configOptions: buildConfigOptions(session),
      models: buildModelsState(session),
      modes: buildModesState(session)
    }
  }

  return {
    sessions,
    deletedSessions,
    shortToken,
    mintSessionId,
    mintMessageId,
    appendLedger,
    writeAtomicJson,
    hydrateFromDisk,
    persistSession,
    createSessionRecord,
    ensureSession,
    markSessionDeleted,
    isSessionDeleted,
    buildConfigOptions,
    buildSessionPayload
  }
}
