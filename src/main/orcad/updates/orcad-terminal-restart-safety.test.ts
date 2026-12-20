import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  REMOTE_UPDATE_CHATS_RUNNING_ERROR,
  REMOTE_UPDATE_CHATS_UNCONFIRMABLE_ERROR,
  REMOTE_UPDATE_CHATS_UNCOUNTED_ERROR
} from '../../../shared/remote-runtime/host-catalog/remote-server-update'
import type { OrcadTerminalCensus } from '../../../shared/remote-runtime/orcad-lifecycle/orcad-terminal-census'
import { orcadPendingActivationPath } from '../../../shared/remote-runtime/serve-supervisor/orcad-supervised-update-handoff'
import { setStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import {
  configureRemoteServerUpdater,
  resetRemoteServerUpdaterForTests
} from '../../runtime/hosts/management/remote-server-updater'
import { readUpdateRestartImpact } from '../../runtime/hosts/management/update-restart-impact'
import { UPDATER_METHODS } from '../../runtime/rpc/methods/updater/updater'
import { TerminalUpdateAdmission } from '../../runtime/terminal/stop/terminal-update-admission'
import { bindOrcadStopTerminalAdmission } from '../host-lifecycle/managed-stop/orcad-stop-terminal-admission'
import { createOrcadRemoteUpdaterController } from './orcad-remote-updater'
import type { StagedOrcadCandidate } from './orcad-remote-updater-staging'
import {
  assertOrcadNativeChatsRestartSafe,
  inspectOrcadNativeChatActivity
} from './orcad-terminal-restart-safety'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  setStructuredAgentSessionHost(null)
  resetRemoteServerUpdaterForTests()
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()))
})

const NO_TERMINALS: OrcadTerminalCensus = {
  liveSessions: 0,
  startedSinceActivation: 0,
  daemonProtocolVersion: null,
  inProcessSessions: 0
}
const CHECK_PIN = { targetTag: 'v1.4.301' }
const INSTALL_PIN = { expectedVersion: '1.4.301' }
const CANDIDATE: StagedOrcadCandidate = {
  fullVersion: '0.1.0+aaaaaaaaaaaa',
  appVersion: '1.4.301',
  buildHash: '0123456789abcdef',
  remoteDir: '/unused',
  daemonProtocol: { protocolVersion: 67, previousProtocolVersions: [66] },
  liveDaemonProtocols: []
}

async function makeStandaloneServer() {
  const userDataPath = await mkdtemp(join(tmpdir(), 'orcad-restart-safety-'))
  cleanups.push(() => rm(userDataPath, { recursive: true, force: true }))
  const admission = new TerminalUpdateAdmission(async () => [])
  bindOrcadStopTerminalAdmission(admission)
  const stops: string[] = []
  const updater = await createOrcadRemoteUpdaterController({
    arch: 'x64',
    userDataPath,
    installRoot: join(userDataPath, 'base', 'orcad'),
    getShutdownTrigger: () => (reason) => stops.push(reason) > 0,
    getAppVersion: () => '1.4.300',
    resolveRelease: async ({ targetTag }) => ({
      available: true,
      release: {
        tag: targetTag ?? 'v1.4.301',
        version: (targetTag ?? 'v1.4.301').slice(1),
        assetName: 'orca-server-linux-x64.tar.gz',
        tarballUrl: 'https://example.invalid/orca-server-linux-x64.tar.gz',
        expectedSha256: 'a'.repeat(64)
      }
    }),
    stageRelease: async ({ release }) => ({ ...CANDIDATE, appVersion: release.version }),
    gcUnpinnedSlots: async () => ({ state: 'collected' }),
    isSlotComplete: async () => true,
    collectTerminalCensus: async () => NO_TERMINALS,
    listDaemonGenerations: async () => [],
    shutdownDelayMs: 0
  })
  configureRemoteServerUpdater(updater, 'supervised-headless-serve', true)
  updater.check('runtime', CHECK_PIN)
  await vi.waitFor(() => expect(updater.getSnapshot('runtime').status.state).toBe('available'))
  await updater.download('runtime')
  await vi.waitFor(() => expect(updater.getSnapshot('runtime').status.state).toBe('downloaded'))

  const installMethod = UPDATER_METHODS.find((method) => method.name === 'updater.install')
  if (!installMethod) {
    throw new Error('updater.install method missing')
  }
  const rpcContextStub = { runtime: { getRuntimeId: () => 'runtime' } }
  const callInstallRpc = (params: { expectedVersion: string; confirmedActiveChatIds?: string[] }) =>
    Promise.resolve().then(() => {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: updater.install accepts UpdaterInstallParams; UPDATER_METHODS.find widens handler params to a union.
      const installParams = params as never
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: updater.install reads only runtime.getRuntimeId() from the RPC context.
      const installContext = rpcContextStub as never
      return installMethod.handler(installParams, installContext)
    })

  return {
    updater,
    admission,
    stops,
    intentPath: orcadPendingActivationPath(userDataPath),
    callInstallRpc,
    async expectOpenToTerminals(): Promise<void> {
      const admitted = await admission.admit(undefined)
      expect(admitted.attachOnly).toBe(false)
      admitted.release()
    }
  }
}

function registerHostStub(options: {
  totalCount: number | (() => number)
  loadedIds: string[]
  visibleStoppedIds: string[]
  inlineChatIds?: string[]
}): void {
  const inlineSet = new Set(options.inlineChatIds ?? [])
  const stub = {
    chatSessionCount: () =>
      typeof options.totalCount === 'function' ? options.totalCount() : options.totalCount,
    loadedSessionIds: () => [...options.loadedIds],
    reads: {
      agentsStoppedByQuit: () =>
        options.visibleStoppedIds.map((sessionId) => ({
          sessionId,
          agent: 'claude',
          worktreeId: null,
          title: `Chat ${sessionId}`
        }))
    },
    deps: {
      store: {
        getConversation: (sessionId: string) =>
          inlineSet.has(sessionId) ? { purpose: 'inline-chat' as const } : {}
      }
    }
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: update-restart-impact reads only chatSessionCount, loadedSessionIds, reads.agentsStoppedByQuit, and deps.store.getConversation.
  setStructuredAgentSessionHost(stub as never)
}

describe('unified update-restart-impact and orcad-terminal-restart-safety chat risk sets (N05)', () => {
  it('succeeds when confirming the reported visible chat alongside a kept provider relay (no unwinnable loop)', async () => {
    registerHostStub({
      totalCount: 2,
      loadedIds: ['visible-1', 'kept-relay-1'],
      visibleStoppedIds: ['visible-1']
    })

    const impact = readUpdateRestartImpact()
    expect(impact.chats.map((chat) => chat.sessionId)).toEqual(['visible-1'])
    expect(impact.unconfirmableActiveChatCount).toBeUndefined()
    expect(inspectOrcadNativeChatActivity()).toEqual({
      count: 1,
      sessionIds: ['visible-1'],
      unconfirmableCount: 0,
      keptCount: 1
    })

    const server = await makeStandaloneServer()
    await expect(server.callInstallRpc(INSTALL_PIN)).rejects.toThrow(
      REMOTE_UPDATE_CHATS_RUNNING_ERROR
    )
    expect(existsSync(server.intentPath)).toBe(false)
    expect(server.stops).toEqual([])

    // Confirming only the visible chat reported by restartImpact succeeds across both RPC and admission checks.
    await expect(
      server.callInstallRpc({
        ...INSTALL_PIN,
        confirmedActiveChatIds: impact.chats.map((chat) => chat.sessionId)
      })
    ).resolves.toMatchObject({ accepted: true, targetVersion: '1.4.301' })
  })

  it('allows restarting without confirmation when only kept provider relays are running', async () => {
    registerHostStub({
      totalCount: 1,
      loadedIds: ['kept-relay-1'],
      visibleStoppedIds: []
    })

    const impact = readUpdateRestartImpact()
    expect(impact.chats).toEqual([])
    expect(impact.unconfirmableActiveChatCount).toBeUndefined()
    expect(() => assertOrcadNativeChatsRestartSafe({ chatSessions: 1 })).not.toThrow()

    const server = await makeStandaloneServer()
    await expect(server.callInstallRpc(INSTALL_PIN)).resolves.toMatchObject({
      accepted: true,
      targetVersion: '1.4.301'
    })
  })

  it('surfaces unconfirmableActiveChatCount and refuses install for hidden inline-chat sessions without leaking private titles', async () => {
    registerHostStub({
      totalCount: 2,
      loadedIds: ['visible-1', 'inline-secret-1'],
      visibleStoppedIds: ['visible-1'],
      inlineChatIds: ['inline-secret-1']
    })

    const impact = readUpdateRestartImpact()
    expect(impact.chats.map((chat) => chat.sessionId)).toEqual(['visible-1'])
    expect(impact.unconfirmableActiveChatCount).toBe(1)
    expect(JSON.stringify(impact)).not.toContain('inline-secret-1')

    const server = await makeStandaloneServer()
    // Even after confirming every listed visible chat, the hidden inline-chat blocks install cleanly.
    await expect(
      server.callInstallRpc({ ...INSTALL_PIN, confirmedActiveChatIds: ['visible-1'] })
    ).rejects.toThrow(REMOTE_UPDATE_CHATS_UNCONFIRMABLE_ERROR)
    await expect(
      server.updater.install('runtime', { ...INSTALL_PIN, confirmedActiveChatIds: ['visible-1'] })
    ).rejects.toThrow(REMOTE_UPDATE_CHATS_UNCONFIRMABLE_ERROR)
    expect(existsSync(server.intentPath)).toBe(false)
    expect(server.stops).toEqual([])
    await server.expectOpenToTerminals()
  })

  it('marks unlisted starting sessions (e.g. starting inline-chat) as unconfirmable in both impact and safety checks', () => {
    registerHostStub({
      totalCount: 1,
      loadedIds: [],
      visibleStoppedIds: []
    })

    const impact = readUpdateRestartImpact()
    expect(impact.chats).toEqual([])
    expect(impact.unconfirmableActiveChatCount).toBe(1)
    expect(() => assertOrcadNativeChatsRestartSafe({})).toThrow(
      REMOTE_UPDATE_CHATS_UNCONFIRMABLE_ERROR
    )
  })

  it('fails closed as uncounted in both readUpdateRestartImpact and assertOrcadNativeChatsRestartSafe when host state throws', () => {
    registerHostStub({
      totalCount: () => {
        throw new Error('host unreadable')
      },
      loadedIds: [],
      visibleStoppedIds: []
    })

    expect(() => readUpdateRestartImpact()).toThrow(REMOTE_UPDATE_CHATS_UNCOUNTED_ERROR)
    expect(() => assertOrcadNativeChatsRestartSafe({})).toThrow(REMOTE_UPDATE_CHATS_UNCOUNTED_ERROR)
  })
})
