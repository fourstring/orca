import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { ANTIGRAVITY_LAUNCH_SPEC } from '../../antigravity/antigravity-acp-launch-spec'
import type { ProviderProcessExit } from '../../provider-process/managed-provider-process'
import type { ProviderProcessLaunch } from '../../provider-process/provider-process-launch'
import { ACP_PROTOCOL_VERSION } from '../generated/acp-protocol.generated'
import type { AcpStructuredLaunch } from '../launch/acp-structured-launch-resolution'
import { AcpScriptedAgent } from '../process/testing/acp-scripted-agent.test-support'
import { AcpSharedServerPool } from '../shared-server/acp-shared-server-pool'
import type { AcpSharedServerProcess } from '../shared-server/acp-shared-server-types'
import { copyAcpConversation } from './acp-conversation-copy'

const dirs: string[] = []
const pools: AcpSharedServerPool[] = []

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.closeAll()))
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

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

describe('copyAcpConversation with shared ACP server pool', () => {
  it('reuses the pooled shared server, authenticates override auth, and closes the forked session on lease teardown', async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), 'orca-agy-copy-shared-'))
    dirs.push(dataDirectory)
    const spec = {
      ...ANTIGRAVITY_LAUNCH_SPEC,
      minimumVersions: undefined,
      privateTempDirectory: undefined,
      account: { ...ANTIGRAVITY_LAUNCH_SPEC.account, prepare: undefined },
      launchAccount: undefined,
      launchGate: undefined
    }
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
      sharedToolProvider: 'antigravity',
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
})
