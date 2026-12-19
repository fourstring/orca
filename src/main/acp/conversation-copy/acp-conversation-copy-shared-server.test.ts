import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ANTIGRAVITY_LAUNCH_SPEC } from '../../antigravity/antigravity-acp-launch-spec'
import { resolveAntigravitySessionSlot } from '../../antigravity/antigravity-session-store'
import { AgentConversationCopyError } from '../../native-chat/conversation-adoption/agent-conversation-copy-error'
import type { ProviderProcessExit } from '../../provider-process/managed-provider-process'
import type { ProviderProcessLaunch } from '../../provider-process/provider-process-launch'
import SyncDatabase from '../../sqlite/sync-database'
import { resetAcpCheckpointForkUnsupportedForTest } from '../capabilities/acp-fork-support'
import { ACP_PROTOCOL_VERSION } from '../generated/acp-protocol.generated'
import type { AcpStructuredLaunch } from '../launch/acp-structured-launch-resolution'
import { AcpScriptedAgent } from '../process/testing/acp-scripted-agent.test-support'
import { FakeAcpChild } from '../process/testing/acp-scripted-connection.test-fixture'
import { AcpSharedServerPool } from '../shared-server/acp-shared-server-pool'
import type { AcpSharedServerProcess } from '../shared-server/acp-shared-server-types'
import { copyAcpConversation } from './acp-conversation-copy'

vi.mock('../../antigravity/antigravity-checkpoint-fork-worker-spawn', async () => {
  const { ForeignSqliteReaderClient } =
    await import('../../foreign-sqlite-readers/foreign-sqlite-reader-client')
  const { handleForeignSqliteReaderRequest } =
    await import('../../foreign-sqlite-readers/foreign-sqlite-reader-dispatch')
  const { inProcessWorker } = await import('../../worker-threads/in-process-worker.test-fixture')
  const worker = inProcessWorker(handleForeignSqliteReaderRequest)
  const client = new ForeignSqliteReaderClient({ workerFactory: worker.factory, log: () => {} })
  return {
    runAntigravityCheckpointForkViaWorker: (
      request: Parameters<typeof client.runAntigravityCheckpointFork>[0]
    ) => client.runAntigravityCheckpointFork(request),
    waitForAntigravityForkWorkerRetired: () => client.antigravityCheckpointForkRetired()
  }
})

const dirs: string[] = []
const pools: AcpSharedServerPool[] = []

afterEach(async () => {
  resetAcpCheckpointForkUnsupportedForTest()
  await Promise.all(pools.splice(0).map((pool) => pool.closeAll()))
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function encodeVarint(value: number): number[] {
  const bytes: number[] = []
  let v = BigInt(value)
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n))
    v >>= 7n
  }
  bytes.push(Number(v))
  return bytes
}

function encodeBytesField(field: number, payload: Uint8Array | number[]): number[] {
  const bytes = Array.from(payload)
  return [...encodeVarint((field << 3) | 2), ...encodeVarint(bytes.length), ...bytes]
}

async function seedAntigravityStore(
  dataDirectory: string,
  sessionId: string,
  options?: { corruptSchema?: boolean; appDataDir?: string }
) {
  const appDataDir = options?.appDataDir ?? join(dataDirectory, '.gemini', 'antigravity-cli')
  await mkdir(join(appDataDir, 'conversations'), { recursive: true })
  await mkdir(join(appDataDir, 'annotations'), { recursive: true })
  await mkdir(join(appDataDir, 'brain', sessionId, '.system_generated', 'logs'), {
    recursive: true
  })
  await writeFile(join(appDataDir, 'annotations', `${sessionId}.pbtxt`), 'title: "Shared"\n')
  await writeFile(
    join(appDataDir, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl'),
    `${[
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nturn one\n</USER_REQUEST>'
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'reply one'
      }),
      JSON.stringify({
        step_index: 2,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nturn two\n</USER_REQUEST>'
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'reply two'
      })
    ].join('\n')}\n`
  )
  const dbPath = join(appDataDir, 'conversations', `${sessionId}.db`)
  const db = new SyncDatabase(dbPath)
  try {
    if (options?.corruptSchema) {
      db.exec('CREATE TABLE steps (idx integer PRIMARY KEY);')
      return appDataDir
    }
    db.exec(`
      CREATE TABLE trajectory_meta (trajectory_id text PRIMARY KEY, cascade_id text, trajectory_type integer, source integer);
      CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, step_payload blob);
      CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob);
      CREATE TABLE executor_metadata (idx integer PRIMARY KEY, data blob);
      CREATE TABLE parent_references (idx integer PRIMARY KEY, data blob);
      CREATE TABLE trajectory_metadata_blob (id text PRIMARY KEY, data blob);
    `)
    db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, ?, ?)').run('traj-1', sessionId, 4, 17)
    const plannerOk = Uint8Array.from(encodeBytesField(20, encodeBytesField(1, Buffer.from('ok'))))
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(0, 14, 3, Buffer.from('u1'))
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(1, 15, 3, plannerOk)
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(2, 14, 3, Buffer.from('u2'))
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(3, 15, 3, plannerOk)
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      0,
      Uint8Array.from([...encodeBytesField(2, [1]), ...encodeBytesField(4, Buffer.from('turn-1'))])
    )
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      1,
      Uint8Array.from([...encodeBytesField(2, [3]), ...encodeBytesField(4, Buffer.from('turn-2'))])
    )
    db.prepare('INSERT INTO executor_metadata VALUES (?, ?)').run(
      0,
      Uint8Array.from([(3 << 3) | 0, 1, ...encodeBytesField(9, Buffer.from('turn-1'))])
    )
    db.prepare('INSERT INTO executor_metadata VALUES (?, ?)').run(
      1,
      Uint8Array.from([(3 << 3) | 0, 3, ...encodeBytesField(9, Buffer.from('turn-2'))])
    )
    db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run(
      'main',
      Uint8Array.from(encodeBytesField(6, Buffer.from(sessionId)))
    )
  } finally {
    db.close()
  }
  return appDataDir
}

function createScriptedSharedProcess(pid: number): {
  agent: AcpScriptedAgent
  process: AcpSharedServerProcess
} {
  const agent = new AcpScriptedAgent()
  const child = Object.assign(new EventEmitter(), {
    pid,
    stdout: agent.stdout,
    stdin: agent.stdin,
    stderr: new PassThrough()
  })
  const exitListeners = new Set<(exit: ProviderProcessExit) => void>()
  let rootVerdict: 'live' | 'exited' = 'live'
  let exitStatus: ProviderProcessExit | null = null
  const process: AcpSharedServerProcess = {
    child,
    get rootVerdict() {
      return rootVerdict
    },
    spawnAbsence: null,
    get lastCloseResult() {
      return rootVerdict === 'exited' ? { root: 'exited' as const, tree: 'exited' as const } : null
    },
    get exitStatus() {
      return exitStatus
    },
    stderrTail: () => '',
    onExit: (listener) => {
      if (exitStatus) {
        listener(exitStatus)
      } else {
        exitListeners.add(listener)
      }
    },
    close: async () => {
      if (rootVerdict !== 'exited') {
        rootVerdict = 'exited'
        exitStatus = { code: 0, signal: null, processless: false }
        agent.close()
        exitListeners.forEach((listener) => listener(exitStatus!))
      }
      return { root: 'exited', tree: 'exited' }
    }
  }
  return { agent, process }
}

function makeTestSpec(sharedServer: boolean) {
  return {
    ...ANTIGRAVITY_LAUNCH_SPEC,
    ...(sharedServer
      ? {
          sharedServer: { stripArgs: ['--yolo'] },
          prepareCopyStore: undefined,
          prepareSessionStore: undefined
        }
      : {}),
    minimumVersions: undefined,
    privateTempDirectory: undefined,
    account: { ...ANTIGRAVITY_LAUNCH_SPEC.account, prepare: undefined },
    launchAccount: undefined,
    launchGate: undefined
  }
}

describe('copyAcpConversation with shared ACP server pool', () => {
  it('reuses the pooled shared server, authenticates override auth, and closes the forked session on lease teardown', async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), 'orca-agy-copy-shared-'))
    dirs.push(dataDirectory)
    const spec = makeTestSpec(true)
    const authenticated: string[] = []
    const closedSessionIds: string[] = []
    let spawnCount = 0

    const pool = new AcpSharedServerPool({
      idleStopMs: 60_000,
      spawnProcess: (_launch: ProviderProcessLaunch) => {
        spawnCount += 1
        const scripted = createScriptedSharedProcess(7000 + spawnCount)
        scripted.agent.on('initialize', (req) =>
          scripted.agent.reply(req, {
            protocolVersion: ACP_PROTOCOL_VERSION,
            agentCapabilities: { sessionCapabilities: { fork: {}, resume: {}, close: {} } },
            authMethods: [{ id: 'gemini-api-key', name: 'Gemini API key' }]
          })
        )
        scripted.agent.on('authenticate', (req) => {
          const methodId =
            typeof req.params === 'object' &&
            req.params !== null &&
            'methodId' in req.params &&
            typeof req.params.methodId === 'string'
              ? req.params.methodId
              : ''
          authenticated.push(methodId)
          scripted.agent.reply(req, {})
        })
        scripted.agent.on('session/new', (req) =>
          scripted.agent.reply(req, { sessionId: 'sess-orig' })
        )
        scripted.agent.on('session/fork', (req) =>
          scripted.agent.reply(req, { sessionId: 'sess-forked' })
        )
        scripted.agent.on('session/close', (req) => {
          if (
            typeof req.params === 'object' &&
            req.params !== null &&
            'sessionId' in req.params &&
            typeof req.params.sessionId === 'string'
          ) {
            closedSessionIds.push(req.params.sessionId)
          }
          scripted.agent.reply(req, {})
        })
        return scripted.process
      }
    })
    pools.push(pool)

    const authConfig = { method: 'gemini-api-key' as const }
    const baseLaunch: AcpStructuredLaunch = {
      spec,
      command: 'agy',
      prefixArgs: [],
      args: ['acp'],
      cwd: dataDirectory,
      env: { HOME: dataDirectory, USERPROFILE: dataDirectory },
      envToDelete: [],
      fullAccess: false,
      resume: null,
      antigravityChatAuth: authConfig
    }

    const activeLease = await pool.open({
      launch: {
        command: baseLaunch.command,
        args: baseLaunch.args,
        cwd: dataDirectory,
        env: baseLaunch.env,
        envToDelete: baseLaunch.envToDelete
      },
      prefixArgs: [],
      stripArgs: ['--yolo'],
      options: {},
      authSignature: JSON.stringify(authConfig),
      agent: 'antigravity',
      dataDirectory,
      resolveCwd: spec.processCwd
    })
    await activeLease.initialize()
    await activeLease.authenticate('gemini-api-key')
    await activeLease.start({ cwd: dataDirectory, mcpServers: [] })

    const copied = await copyAcpConversation(
      {
        spec,
        dataDirectory,
        readLaunch: async () => baseLaunch,
        connect: () => {
          throw new Error(
            'copyAcpConversation must reuse sharedServers instead of spawning a second child'
          )
        }
      },
      {
        identity: {
          sessionId: 'chat-1',
          workspaceId: 'w1',
          hostId: 'local',
          agent: 'antigravity',
          providerHandle: null
        },
        providerSessionId: 'sess-orig',
        accountHome: { variable: 'GEMINI_HOME', path: join(dataDirectory, '.gemini') }
      },
      {
        sharedServers: pool,
        track: () => {}
      }
    )

    expect(copied.sessionId).toBe('sess-forked')
    expect(spawnCount).toBe(1)
    expect(authenticated).toEqual(['gemini-api-key'])
    expect(closedSessionIds).toEqual(['sess-forked'])
    expect(activeLease.closed).toBe(false)
    await activeLease.close()
  })

  it('truncates offline and validates via session/resume on the warm shared server for mid-conversation checkpoints', async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), 'orca-agy-copy-ckpt-'))
    dirs.push(dataDirectory)
    const sourceSessionId = '11111111-1111-4111-8111-111111111111'
    const appDataDir = await seedAntigravityStore(dataDirectory, sourceSessionId)
    const spec = makeTestSpec(true)
    const resumedIds: string[] = []
    const closedSessionIds: string[] = []
    let spawnCount = 0

    const pool = new AcpSharedServerPool({
      idleStopMs: 60_000,
      spawnProcess: (_launch: ProviderProcessLaunch) => {
        spawnCount += 1
        const scripted = createScriptedSharedProcess(7100 + spawnCount)
        scripted.agent.on('initialize', (req) =>
          scripted.agent.reply(req, {
            protocolVersion: ACP_PROTOCOL_VERSION,
            agentCapabilities: { sessionCapabilities: { fork: {}, resume: {}, close: {} } }
          })
        )
        scripted.agent.on('session/new', (req) =>
          scripted.agent.reply(req, { sessionId: sourceSessionId })
        )
        scripted.agent.on('session/resume', (req) => {
          const sid =
            typeof req.params === 'object' &&
            req.params !== null &&
            'sessionId' in req.params &&
            typeof req.params.sessionId === 'string'
              ? req.params.sessionId
              : ''
          resumedIds.push(sid)
          scripted.agent.reply(req, {})
        })
        scripted.agent.on('session/close', (req) => {
          if (
            typeof req.params === 'object' &&
            req.params !== null &&
            'sessionId' in req.params &&
            typeof req.params.sessionId === 'string'
          ) {
            closedSessionIds.push(req.params.sessionId)
          }
          scripted.agent.reply(req, {})
        })
        return scripted.process
      }
    })
    pools.push(pool)

    const baseLaunch: AcpStructuredLaunch = {
      spec,
      command: 'agy',
      prefixArgs: [],
      args: ['acp'],
      cwd: dataDirectory,
      env: { HOME: dataDirectory, USERPROFILE: dataDirectory },
      envToDelete: [],
      fullAccess: false,
      resume: null
    }
    const activeLease = await pool.open({
      launch: {
        command: baseLaunch.command,
        args: baseLaunch.args,
        cwd: dataDirectory,
        env: baseLaunch.env,
        envToDelete: baseLaunch.envToDelete
      },
      prefixArgs: [],
      stripArgs: ['--yolo'],
      options: {},
      agent: 'antigravity',
      dataDirectory,
      resolveCwd: spec.processCwd
    })
    await activeLease.initialize()
    await activeLease.start({ cwd: dataDirectory, mcpServers: [] })

    const copied = await copyAcpConversation(
      {
        spec,
        dataDirectory,
        readLaunch: async () => baseLaunch,
        connect: () => {
          throw new Error('must reuse shared server')
        }
      },
      {
        identity: {
          sessionId: 'chat-ckpt',
          workspaceId: 'w1',
          hostId: 'local',
          agent: 'antigravity',
          providerHandle: null
        },
        providerSessionId: sourceSessionId,
        accountHome: { variable: 'GEMINI_HOME', path: join(dataDirectory, '.gemini') },
        checkpoint: {
          selectedItemId: `legacy:antigravity:${sourceSessionId}:step:1`,
          settled: true,
          latest: false
        }
      },
      { sharedServers: pool, track: () => {} }
    )

    expect(copied.sessionId).not.toBe(sourceSessionId)
    expect(spawnCount).toBe(1)
    expect(resumedIds).toEqual([copied.sessionId])
    expect(closedSessionIds).toEqual([copied.sessionId])
    expect(activeLease.closed).toBe(false)

    // Verify truncated DB has only steps 0..1 while source remains intact.
    const forkedDb = new SyncDatabase(join(appDataDir, 'conversations', `${copied.sessionId}.db`), {
      readonly: true
    })
    try {
      expect(
        forkedDb
          .prepare('SELECT idx FROM steps ORDER BY idx')
          .all()
          .map((r) => r.idx)
      ).toEqual([0, 1])
    } finally {
      forkedDb.close()
    }
    await activeLease.close()
  })

  it('closes resumed session before rolling back forked files when session/resume is aborted mid-flight', async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), 'orca-agy-copy-rollback-'))
    dirs.push(dataDirectory)
    const sourceSessionId = '22222222-2222-4222-8222-222222222222'
    const appDataDir = await seedAntigravityStore(dataDirectory, sourceSessionId)
    const spec = makeTestSpec(true)
    const events: string[] = []
    let forkedFilePresentDuringClose = false
    const abortController = new AbortController()
    const pool = new AcpSharedServerPool({
      idleStopMs: 60_000,
      spawnProcess: () => {
        const scripted = createScriptedSharedProcess(7201)
        scripted.agent.on('initialize', (req) =>
          scripted.agent.reply(req, {
            protocolVersion: ACP_PROTOCOL_VERSION,
            agentCapabilities: { sessionCapabilities: { fork: {}, resume: {}, close: {} } }
          })
        )
        scripted.agent.on('session/resume', () => {
          events.push('resume')
          // Abort while agy has the forked session open; lease teardown must close it before unlink.
          abortController.abort(new Error('user cancelled fork'))
        })
        scripted.agent.on('session/close', (req) => {
          events.push('close')
          void readdir(join(appDataDir, 'conversations')).then((files) => {
            forkedFilePresentDuringClose = files.some(
              (f) => f.endsWith('.db') && f !== `${sourceSessionId}.db`
            )
            scripted.agent.reply(req, {})
          })
        })
        return scripted.process
      }
    })
    pools.push(pool)

    const baseLaunch: AcpStructuredLaunch = {
      spec,
      command: 'agy',
      prefixArgs: [],
      args: ['acp'],
      cwd: dataDirectory,
      env: { HOME: dataDirectory, USERPROFILE: dataDirectory },
      envToDelete: [],
      fullAccess: false,
      resume: null
    }
    await expect(
      copyAcpConversation(
        {
          spec,
          dataDirectory,
          readLaunch: async () => baseLaunch,
          connect: () => {
            throw new Error('must reuse shared server')
          }
        },
        {
          identity: {
            sessionId: 'chat-rb',
            workspaceId: 'w1',
            hostId: 'local',
            agent: 'antigravity',
            providerHandle: null
          },
          providerSessionId: sourceSessionId,
          accountHome: { variable: 'GEMINI_HOME', path: join(dataDirectory, '.gemini') },
          checkpoint: {
            selectedItemId: `legacy:antigravity:${sourceSessionId}:step:1`,
            settled: true,
            latest: false
          }
        },
        { sharedServers: pool, signal: abortController.signal, track: () => {} }
      )
    ).rejects.toThrow()

    expect(events).toEqual(['resume', 'close'])
    expect(forkedFilePresentDuringClose).toBe(true)
    expect(await readdir(join(appDataDir, 'conversations'))).toEqual([`${sourceSessionId}.db`])
    expect(await readdir(join(appDataDir, 'brain'))).toEqual([sourceSessionId])
    expect(await readdir(join(appDataDir, 'annotations'))).toEqual([`${sourceSessionId}.pbtxt`])
  })

  it('logs warning and throws clear AgentConversationCopyError on unsupported schema without breaking tip forks', async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), 'orca-agy-copy-schema-'))
    dirs.push(dataDirectory)
    const sourceSessionId = '33333333-3333-4333-8333-333333333333'
    await seedAntigravityStore(dataDirectory, sourceSessionId, { corruptSchema: true })
    const spec = makeTestSpec(true)
    const pool = new AcpSharedServerPool({
      idleStopMs: 60_000,
      spawnProcess: () => {
        const scripted = createScriptedSharedProcess(7301)
        scripted.agent.on('initialize', (req) =>
          scripted.agent.reply(req, {
            protocolVersion: ACP_PROTOCOL_VERSION,
            agentCapabilities: { sessionCapabilities: { fork: {}, resume: {}, close: {} } }
          })
        )
        scripted.agent.on('session/fork', (req) =>
          scripted.agent.reply(req, { sessionId: 'tip-fork-ok' })
        )
        scripted.agent.on('session/close', (req) => scripted.agent.reply(req, {}))
        return scripted.process
      }
    })
    pools.push(pool)

    const warn = vi.fn()
    const baseLaunch: AcpStructuredLaunch = {
      spec,
      command: 'agy',
      prefixArgs: [],
      args: ['acp'],
      cwd: dataDirectory,
      env: { HOME: dataDirectory, USERPROFILE: dataDirectory },
      envToDelete: [],
      fullAccess: false,
      resume: null
    }
    await expect(
      copyAcpConversation(
        {
          spec,
          dataDirectory,
          logger: { warn, error: () => {} },
          readLaunch: async () => baseLaunch,
          connect: () => {
            throw new Error('must reuse shared server')
          }
        },
        {
          identity: {
            sessionId: 'chat-schema',
            workspaceId: 'w1',
            hostId: 'local',
            agent: 'antigravity',
            providerHandle: null
          },
          providerSessionId: sourceSessionId,
          accountHome: { variable: 'GEMINI_HOME', path: join(dataDirectory, '.gemini') },
          checkpoint: {
            selectedItemId: `legacy:antigravity:${sourceSessionId}:step:1`,
            settled: true,
            latest: false
          }
        },
        { sharedServers: pool, track: () => {} }
      )
    ).rejects.toThrow(AgentConversationCopyError)
    expect(warn).toHaveBeenCalled()

    // Tip fork (latest: true) still succeeds via standard ACP session/fork.
    const tipFork = await copyAcpConversation(
      {
        spec,
        dataDirectory,
        readLaunch: async () => baseLaunch,
        connect: () => {
          throw new Error('must reuse shared server')
        }
      },
      {
        identity: {
          sessionId: 'chat-schema',
          workspaceId: 'w1',
          hostId: 'local',
          agent: 'antigravity',
          providerHandle: null
        },
        providerSessionId: sourceSessionId,
        accountHome: { variable: 'GEMINI_HOME', path: join(dataDirectory, '.gemini') },
        checkpoint: {
          selectedItemId: `legacy:antigravity:${sourceSessionId}:step:3`,
          settled: true,
          latest: true
        }
      },
      { sharedServers: pool, track: () => {} }
    )
    expect(tipFork.sessionId).toBe('tip-fork-ok')

    // Unsettled tip fork must be refused before invoking session/fork.
    await expect(
      copyAcpConversation(
        {
          spec,
          dataDirectory,
          readLaunch: async () => baseLaunch,
          connect: () => {
            throw new Error('must reuse shared server')
          }
        },
        {
          identity: {
            sessionId: 'chat-schema',
            workspaceId: 'w1',
            hostId: 'local',
            agent: 'antigravity',
            providerHandle: null
          },
          providerSessionId: sourceSessionId,
          accountHome: { variable: 'GEMINI_HOME', path: join(dataDirectory, '.gemini') },
          checkpoint: {
            selectedItemId: `legacy:antigravity:${sourceSessionId}:step:3`,
            settled: false,
            latest: true
          }
        },
        { sharedServers: pool, track: () => {} }
      )
    ).rejects.toThrow(AgentConversationCopyError)
  })
})

describe('copyAcpConversation with Antigravity isolated copy slots', () => {
  it('truncates inside the target copy slot, validates via session/resume, and leaves parent slot untouched', async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), 'orca-agy-copy-slot-'))
    dirs.push(dataDirectory)
    const sourceSessionId = '44444444-4444-4444-8444-444444444444'
    const geminiDir = join(dataDirectory, '.gemini')
    const parentSlotDir = resolveAntigravitySessionSlot(
      dataDirectory,
      'chat-parent',
      geminiDir
    ).slotDir
    const childSlotDir = resolveAntigravitySessionSlot(
      dataDirectory,
      'chat-child',
      geminiDir
    ).slotDir
    await seedAntigravityStore(dataDirectory, sourceSessionId, { appDataDir: parentSlotDir })

    const spec = makeTestSpec(false)
    const baseLaunch: AcpStructuredLaunch = {
      spec,
      command: 'agy',
      prefixArgs: [],
      args: ['acp'],
      cwd: dataDirectory,
      env: { HOME: dataDirectory, USERPROFILE: dataDirectory },
      envToDelete: [],
      fullAccess: false,
      resume: null
    }
    const spawnedArgs: (readonly string[])[] = []
    const resumedIds: string[] = []

    const copied = await copyAcpConversation(
      {
        spec,
        dataDirectory,
        readLaunch: async () => baseLaunch,
        connect: (launch, options) => {
          spawnedArgs.push(launch.args)
          const agent = new AcpScriptedAgent()
          agent.on('initialize', (req) =>
            agent.reply(req, {
              protocolVersion: ACP_PROTOCOL_VERSION,
              agentCapabilities: { sessionCapabilities: { fork: {}, resume: {}, close: {} } }
            })
          )
          agent.on('session/resume', (req) => {
            const sid =
              typeof req.params === 'object' &&
              req.params !== null &&
              'sessionId' in req.params &&
              typeof req.params.sessionId === 'string'
                ? req.params.sessionId
                : ''
            resumedIds.push(sid)
            agent.reply(req, {})
          })
          agent.on('session/close', (req) => agent.reply(req, {}))
          return new FakeAcpChild(launch, options, agent)
        }
      },
      {
        identity: {
          sessionId: 'chat-parent',
          workspaceId: 'w1',
          hostId: 'local',
          agent: 'antigravity',
          providerHandle: null
        },
        targetSessionId: 'chat-child',
        providerSessionId: sourceSessionId,
        accountHome: { variable: 'GEMINI_HOME', path: geminiDir },
        checkpoint: {
          selectedItemId: `legacy:antigravity:${sourceSessionId}:step:1`,
          settled: true,
          latest: false
        }
      },
      { track: () => {} }
    )

    expect(copied.sessionId).not.toBe(sourceSessionId)
    expect(resumedIds).toEqual([copied.sessionId])
    expect(spawnedArgs).toHaveLength(1)
    expect(spawnedArgs[0]).toContain('--gemini-dir')
    expect(spawnedArgs[0]).toContain('--app-data-dir')

    // Child slot keeps only the truncated forked DB; staged parent copy was removed by finalize().
    expect(await readdir(join(childSlotDir, 'conversations'))).toEqual([`${copied.sessionId}.db`])
    expect(await readdir(join(childSlotDir, 'brain'))).toEqual([copied.sessionId])
    const childDb = new SyncDatabase(
      join(childSlotDir, 'conversations', `${copied.sessionId}.db`),
      {
        readonly: true
      }
    )
    try {
      expect(
        childDb
          .prepare('SELECT idx FROM steps ORDER BY idx')
          .all()
          .map((r) => r.idx)
      ).toEqual([0, 1])
    } finally {
      childDb.close()
    }

    // Parent slot stays completely untouched.
    expect(await readdir(join(parentSlotDir, 'conversations'))).toEqual([`${sourceSessionId}.db`])
    const parentDb = new SyncDatabase(
      join(parentSlotDir, 'conversations', `${sourceSessionId}.db`),
      { readonly: true }
    )
    try {
      expect(
        parentDb
          .prepare('SELECT idx FROM steps ORDER BY idx')
          .all()
          .map((r) => r.idx)
      ).toEqual([0, 1, 2, 3])
    } finally {
      parentDb.close()
    }
  })
})
