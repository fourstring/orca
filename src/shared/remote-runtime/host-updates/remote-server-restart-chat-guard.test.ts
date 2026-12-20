import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  REMOTE_UPDATE_CHATS_RUNNING_ERROR,
  REMOTE_UPDATE_CHATS_UNCONFIRMABLE_ERROR,
  type RemoteServerUpdateInstallOptions,
  type RemoteServerUpdateRestartImpact
} from '../host-catalog/remote-server-update'
import { setStructuredAgentSessionHost } from '../../../main/native-chat/agent-session-wire/host/structured-agent-session-registry'
import { assertOrcadNativeChatsRestartSafe } from '../../../main/orcad/updates/orcad-terminal-restart-safety'
import { readUpdateRestartImpact } from '../../../main/runtime/hosts/management/update-restart-impact'
import {
  requestRemoteServerInstallOrHold,
  type RestartImpactTransport
} from './remote-server-restart-chat-guard'
import {
  isRemoteServerBatchUpdatable,
  type RemoteServerUpdateEntry
} from './remote-server-update-entry'

afterEach(() => {
  setStructuredAgentSessionHost(null)
})

const BASE_ENTRY: RemoteServerUpdateEntry = {
  environmentId: 'env-1',
  name: 'linux-box',
  phase: 'downloaded',
  currentVersion: '1.4.300',
  targetVersion: '1.4.301',
  progress: null,
  runtimeId: 'rt-1',
  liveTabCount: 0,
  liveLeafCount: 0,
  support: {
    installMode: 'supervised-headless-serve',
    automatic: true,
    reason: 'available'
  },
  error: null
}

function makeInstallResult() {
  return {
    accepted: true as const,
    fromVersion: '1.4.300',
    targetVersion: '1.4.301',
    runtimeId: 'rt-1'
  }
}

describe('requestRemoteServerInstallOrHold with unified restart impact and safety checks (N05)', () => {
  it('holds on visible chat alongside a kept relay, then succeeds once the reported visible chat is confirmed', async () => {
    const hostStub = {
      chatSessionCount: () => 2,
      loadedSessionIds: () => ['visible-1', 'kept-relay-1'],
      reads: {
        agentsStoppedByQuit: () => [
          { sessionId: 'visible-1', agent: 'claude', worktreeId: null, title: 'Visible chat' }
        ]
      },
      deps: {
        store: {
          getConversation: () => ({})
        }
      }
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: restart impact reads only chatSessionCount, loadedSessionIds, reads.agentsStoppedByQuit, and deps.store.getConversation.
    setStructuredAgentSessionHost(hostStub as never)

    const install = vi.fn(async (_id: string, options?: RemoteServerUpdateInstallOptions) => {
      assertOrcadNativeChatsRestartSafe({ confirmedActiveChatIds: options?.confirmedActiveChatIds })
      return makeInstallResult()
    })
    const transport: RestartImpactTransport = {
      getRestartImpact: async () => readUpdateRestartImpact(),
      install
    }

    const first = await requestRemoteServerInstallOrHold(BASE_ENTRY, transport)
    expect(first.state).toBe('held')
    if (first.state !== 'held') {
      throw new Error('expected held state')
    }
    expect(first.entry).toMatchObject({
      phase: 'available',
      activeChatCount: 1,
      confirmActiveChatIds: ['visible-1'],
      unconfirmableActiveChatCount: undefined,
      error: REMOTE_UPDATE_CHATS_RUNNING_ERROR
    })
    expect(isRemoteServerBatchUpdatable(first.entry)).toBe(false)
    expect(install).not.toHaveBeenCalled()

    const second = await requestRemoteServerInstallOrHold(
      BASE_ENTRY,
      transport,
      first.entry.confirmActiveChatIds
    )
    expect(second.state).toBe('restarting')
    expect(install).toHaveBeenCalledExactlyOnceWith('env-1', {
      expectedVersion: '1.4.301',
      confirmedActiveChatIds: ['visible-1']
    })
  })

  it('surfaces a clear stop-first blocking state for hidden inline-chat sessions instead of re-prompting a confirmable list', async () => {
    const hostStub = {
      chatSessionCount: () => 2,
      loadedSessionIds: () => ['visible-1', 'inline-1'],
      reads: {
        agentsStoppedByQuit: () => [
          { sessionId: 'visible-1', agent: 'claude', worktreeId: null, title: 'Visible chat' }
        ]
      },
      deps: {
        store: {
          getConversation: (sessionId: string) =>
            sessionId === 'inline-1' ? { purpose: 'inline-chat' as const } : {}
        }
      }
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: restart impact reads only chatSessionCount, loadedSessionIds, reads.agentsStoppedByQuit, and deps.store.getConversation.
    setStructuredAgentSessionHost(hostStub as never)

    const install = vi.fn(async () => makeInstallResult())
    const transport: RestartImpactTransport = {
      getRestartImpact: async () => readUpdateRestartImpact(),
      install
    }

    const held = await requestRemoteServerInstallOrHold(BASE_ENTRY, transport, ['visible-1'])
    expect(held.state).toBe('held')
    if (held.state !== 'held') {
      throw new Error('expected held state')
    }
    expect(held.entry).toMatchObject({
      phase: 'available',
      activeChatCount: 2,
      unconfirmableActiveChatCount: 1,
      confirmActiveChatIds: undefined,
      error: REMOTE_UPDATE_CHATS_UNCONFIRMABLE_ERROR
    })
    expect(isRemoteServerBatchUpdatable(held.entry)).toBe(false)
    expect(install).not.toHaveBeenCalled()
  })

  it('transitions to stop-first hold on a late-race unconfirmable error or an unwinnable server refusal', async () => {
    let impact: RemoteServerUpdateRestartImpact = { chats: [], terminalPtyIds: [] }
    const raceTransport: RestartImpactTransport = {
      getRestartImpact: vi.fn(async () => impact),
      install: vi.fn(async () => {
        impact = { chats: [], unconfirmableActiveChatCount: 1, terminalPtyIds: [] }
        throw new Error(REMOTE_UPDATE_CHATS_UNCONFIRMABLE_ERROR)
      })
    }
    const raceHeld = await requestRemoteServerInstallOrHold(BASE_ENTRY, raceTransport)
    expect(raceHeld.state).toBe('held')
    if (raceHeld.state === 'held') {
      expect(raceHeld.entry).toMatchObject({
        unconfirmableActiveChatCount: 1,
        confirmActiveChatIds: undefined,
        error: REMOTE_UPDATE_CHATS_UNCONFIRMABLE_ERROR
      })
    }

    // Even against an older server that rejects with chats_running after all visible chats were confirmed, never loop.
    const olderServerTransport: RestartImpactTransport = {
      getRestartImpact: vi.fn(async () => ({
        chats: [{ sessionId: 'visible-1', agent: 'claude', worktreeId: null, title: 'Visible' }],
        terminalPtyIds: []
      })),
      install: vi.fn(async () => {
        throw new Error(REMOTE_UPDATE_CHATS_RUNNING_ERROR)
      })
    }
    const fallbackHeld = await requestRemoteServerInstallOrHold(BASE_ENTRY, olderServerTransport, [
      'visible-1'
    ])
    expect(fallbackHeld.state).toBe('held')
    if (fallbackHeld.state === 'held') {
      expect(fallbackHeld.entry).toMatchObject({
        unconfirmableActiveChatCount: 1,
        confirmActiveChatIds: undefined,
        error: REMOTE_UPDATE_CHATS_UNCONFIRMABLE_ERROR
      })
    }
  })

  it('forwards only confirmed chat IDs that are still active at install time', async () => {
    const install = vi.fn(async () => makeInstallResult())
    const transport: RestartImpactTransport = {
      getRestartImpact: async () => ({
        chats: [{ sessionId: 'chat-a', agent: 'claude', worktreeId: null, title: 'Chat A' }],
        terminalPtyIds: []
      }),
      install
    }

    const result = await requestRemoteServerInstallOrHold(BASE_ENTRY, transport, [
      'chat-a',
      'chat-ended'
    ])
    expect(result.state).toBe('restarting')
    expect(install).toHaveBeenCalledExactlyOnceWith('env-1', {
      expectedVersion: '1.4.301',
      confirmedActiveChatIds: ['chat-a']
    })
  })
})
