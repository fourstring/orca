import { beforeEach, expect, it, vi } from 'vitest'
import type { AgentSessionRecord } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import {
  agentSessionLeaseFixture,
  agentSessionRecordFixture
} from '../../../../shared/agent-session/lifecycle/records/agent-session-record.test-fixture'
import { WORKSPACE_CLEANUP_RULE_GRACE_MS } from '../../../../shared/workspace-cleanup/workspace-cleanup-evaluation'
import {
  forgetHostNativeChats,
  listHostNativeChats,
  nativeChatWorkspaceFolder
} from './deleted-workspace-native-chats'

const recordsById = vi.hoisted(() => new Map<string, AgentSessionRecord>())
const forgottenIds = vi.hoisted(() => [] as string[])
const removedStatuses = vi.hoisted(() => [] as { sessionId: string; agent: string }[])
const host = vi.hoisted(() => ({
  deps: {
    store: {
      readOnly: false,
      listRecords: () => [...recordsById.values()],
      getRecord: (sessionId: string) => recordsById.get(sessionId) ?? null,
      forgetIdleChat: async (forget: { sessionId: string }) => {
        forgottenIds.push(forget.sessionId)
        return true
      }
    }
  },
  serialize: (_sessionId: string, work: () => Promise<boolean>) => work(),
  hasSession: () => false,
  isSessionTabVisible: () => false,
  mutations: {
    removeStatus: (entries: { sessionId: string; agent: string }[]) => {
      removedStatuses.push(...entries)
    }
  }
}))
vi.mock('../../../native-chat/agent-session-wire/host/structured-agent-session-registry', () => ({
  getStructuredAgentSessionHost: () => host
}))

beforeEach(() => {
  recordsById.clear()
  forgottenIds.length = 0
  removedStatuses.length = 0
})

function releasedWorktreeRecord(
  sessionId: string,
  overrides: Partial<AgentSessionRecord> = {}
): AgentSessionRecord {
  const lease = agentSessionLeaseFixture({
    sessionId,
    claimStatus: 'released',
    ownerProcess: null,
    reservedSpawnToken: null,
    unreconciled: false
  })
  const base = agentSessionRecordFixture(lease)
  return {
    ...base,
    sessionId,
    provider: 'codex',
    location: {
      executionHostId: 'local',
      wslDistro: null,
      workspaceId: 'repo-1::/workspaces/app/gone',
      workspaceKind: 'git-worktree'
    },
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides
  }
}

it('drops a swept chat from the status readers, so its usage-limit stop goes too', async () => {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the sweep reads only these fields.
  const chat = {
    sessionId: 'swept',
    provider: 'codex',
    location: {},
    createdAt: 1
  } as unknown as AgentSessionRecord

  const result = await forgetHostNativeChats([chat], async () => true)

  expect(result.deleted).toBe(1)
  expect(removedStatuses).toEqual([{ sessionId: 'swept', agent: 'codex' }])
})

it('preserves purpose=inline-chat records while forgetting ordinary native chats of a deleted worktree', async () => {
  const ordinary = releasedWorktreeRecord('ordinary-chat-1', { createdAt: 2_000 })
  const inlineChat = releasedWorktreeRecord('inline-chat-1', {
    purpose: 'inline-chat',
    createdAt: 3_000
  })
  recordsById.set(ordinary.sessionId, ordinary)
  recordsById.set(inlineChat.sessionId, inlineChat)

  const now = 1_000 + WORKSPACE_CLEANUP_RULE_GRACE_MS + 60_000
  expect(nativeChatWorkspaceFolder(ordinary, now)).toBe('/workspaces/app/gone')
  expect(nativeChatWorkspaceFolder(inlineChat, now)).toBeNull()
  expect(listHostNativeChats().map((record) => record.sessionId)).toEqual(['ordinary-chat-1'])

  const result = await forgetHostNativeChats([ordinary, inlineChat], async () => true)

  expect(result.deleted).toBe(1)
  expect(forgottenIds).toEqual(['ordinary-chat-1'])
  expect(removedStatuses).toEqual([{ sessionId: 'ordinary-chat-1', agent: 'codex' }])

  // Even a stale snapshot without purpose is still protected by the live store record inside the lane.
  const { purpose: _omitted, ...staleInlineSnapshot } = inlineChat
  const staleResult = await forgetHostNativeChats([staleInlineSnapshot], async () => true)
  expect(staleResult.deleted).toBe(0)
  expect(forgottenIds).toEqual(['ordinary-chat-1'])
})
