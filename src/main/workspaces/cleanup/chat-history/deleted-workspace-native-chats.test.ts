import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentSessionRecord } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import {
  agentSessionLeaseFixture,
  agentSessionRecordFixture
} from '../../../../shared/agent-session/lifecycle/records/agent-session-record.test-fixture'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import { composeWorktreeId } from '../../../../shared/worktree/id'
import { WORKSPACE_CLEANUP_RULE_GRACE_MS } from '../../../../shared/workspace-cleanup/workspace-cleanup-evaluation'
import { JournalIndeterminateWriteError } from '../../../native-chat/agent-session-journal/journal-sql-owner-worker'
import type { RuntimeStore } from '../../../runtime/construction/runtime-store-contract'
import { ChatHistorySweepSchedule } from './chat-history-sweep-schedule'
import {
  deleteChatHistoryOfDeletedWorkspaces,
  sweepDeletedWorkspaceChatHistory
} from './deleted-workspace-chat-history'
import {
  forgetHostNativeChats,
  listHostNativeChats,
  nativeChatWorkspaceFolder
} from './deleted-workspace-native-chats'
import { OldOrcaChats } from './old-orca-chats'

const recordsById = vi.hoisted(() => new Map<string, AgentSessionRecord>())
const forgottenIds = vi.hoisted((): string[] => [])
const removedStatuses = vi.hoisted((): { sessionId: string; agent: string }[] => [])
const host = vi.hoisted(() => ({
  deps: {
    store: {
      readOnly: false,
      listRecords: vi.fn<() => AgentSessionRecord[]>(() => [...recordsById.values()]),
      listConversations: () => [],
      listWorkspaceSessions: () => ({ sessionIds: [], hasUnreadable: false }),
      listVisibleSessionIds: () => [],
      listBackgroundSessionIds: () => [],
      isSessionTabVisible: () => false,
      isSessionInBackground: () => false,
      isSessionExplicitlyClosed: () => true,
      getRecord: (sessionId: string) => recordsById.get(sessionId) ?? null,
      chatBytes: vi.fn(async (ids: readonly string[]) => new Map(ids.map((id) => [id, 1024]))),
      forgetIdleChat: vi.fn(
        async (
          forget: { sessionId: string },
          should: () => Promise<boolean>,
          starting?: () => void
        ) => {
          const deleted = await should()
          if (deleted) {
            starting?.()
            forgottenIds.push(forget.sessionId)
          }
          return deleted
        }
      )
    }
  },
  serialize: (_sessionId: string, work: () => Promise<boolean>) => work(),
  hasSession: () => false,
  isSessionTabVisible: () => false,
  mutations: {
    removeStatus: vi.fn((entries: { sessionId: string; agent: string }[]) => {
      removedStatuses.push(...entries)
    })
  }
}))
vi.mock('../../../native-chat/agent-session-wire/host/structured-agent-session-registry', () => ({
  getStructuredAgentSessionHost: () => host
}))

vi.mock('../../../codex/history/cleanup/codex-archived-rollout-discovery', () => ({
  createHostChatHistorySessionLister: () => async () => {
    throw new Error('A selected Orca chat sweep must never list transcripts')
  }
}))

let root = ''
beforeEach(() => {
  recordsById.clear()
  forgottenIds.length = 0
  removedStatuses.length = 0
  host.deps.store.listRecords.mockImplementation(() => [...recordsById.values()])
  host.mutations.removeStatus.mockClear()
})
afterEach(() => {
  vi.restoreAllMocks()
  recordsById.clear()
  forgottenIds.length = 0
  removedStatuses.length = 0
  host.deps.store.listRecords.mockImplementation(() => [...recordsById.values()])
  host.mutations.removeStatus.mockClear()
  void (root && rmSync(root, { recursive: true, force: true }))
  root = ''
})

function selectedChatsFixture() {
  root = mkdtempSync(join(tmpdir(), 'orca-selected-chats-'))
  const workspaceDir = join(root, 'workspaces')
  const repo = { id: 'demo', path: join(root, 'demo'), kind: 'git' }
  const parent = join(workspaceDir, 'demo')
  mkdirSync(join(parent, 'live'), { recursive: true })
  let listed: { folderPath: string }[] = []
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the real folder proof uses this subset of the catalog.
  const store = {
    getRepos: () => [repo],
    getFolderWorkspaces: () => listed,
    getAllWorktreeMeta: () => ({}),
    getAllWorktreeMetaForHost: () => ({}),
    getSettings: () => ({
      workspaceDir,
      nestWorkspaces: true,
      deleteOrcaChatsWithWorkspace: true,
      deleteAgentTranscriptsWithWorkspace: true
    })
  } as unknown as RuntimeStore
  const now = Date.parse('2026-06-01T12:00:00.000Z')
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const oldAt = now - WORKSPACE_CLEANUP_RULE_GRACE_MS - 60_000
  host.deps.store.listRecords.mockReturnValue(
    ['gone-a', 'gone-b', 'live'].map((name) => {
      const path = join(parent, name)
      const chat = folderChat(name, composeWorktreeId(repo.id, path), path, oldAt)
      return { ...chat, location: { ...chat.location, workspaceKind: 'git-worktree' } }
    })
  )
  return {
    store,
    signal: new AbortController().signal,
    breakListing() {
      const loop = join(root, 'loop')
      symlinkSync(loop, loop, 'junction')
      listed = [{ folderPath: loop }]
    }
  }
}

it('deletes only previewed chats whose workspace is gone, and refuses an unprovable catalog', async () => {
  const { store, signal, breakListing } = selectedChatsFixture()
  const ids = new Set(['gone-b', 'live'])
  const committed: string[] = []
  const options = {
    orcaChatDeletion: {
      started: () => {},
      settled: (id: string, deleted: boolean | null) => {
        if (deleted) {
          committed.push(id)
        }
      }
    }
  }
  const result = await deleteChatHistoryOfDeletedWorkspaces(store, signal, ids, options)
  expect(result.orcaChats.deleted).toBe(1)
  expect(committed).toEqual(['gone-b'])
  breakListing()
  const unchecked = await deleteChatHistoryOfDeletedWorkspaces(store, signal, ids, options)
  expect(unchecked.notScanned).toBe(true)
  expect(committed).toEqual(['gone-b'])
})

it('reports uncertainty when the journal writer stops after accepting a delete', async () => {
  const { store, signal } = selectedChatsFixture()
  const chat = host.deps.store.listRecords()[0]
  const picked = new Map([[chat.sessionId, { bytes: 1024, lastUsedAt: chat.updatedAt }]])
  host.deps.store.forgetIdleChat.mockImplementationOnce(async (_forget, should, started) => {
    if (await should()) {
      started?.()
      throw new JournalIndeterminateWriteError('writer exited before acknowledgement')
    }
    return false
  })
  const schedule = new ChatHistorySweepSchedule(store, signal)
  await expect(
    schedule.deleteOrcaChats(picked, Date.now() + 600_000, async () => {})
  ).resolves.toEqual({
    status: 'reply-unknown'
  })
})

it('stops between native chat folders when their sweep budget is spent', async () => {
  const { store, signal } = selectedChatsFixture()
  const result = await deleteChatHistoryOfDeletedWorkspaces(
    store,
    signal,
    new Set(['gone-a', 'gone-b']),
    { budgetEndsAt: 0 }
  )
  expect(result.orcaChats.deleted).toBe(1)
})

it('rejects a preview after its expiresAt deadline passes', async () => {
  const { store, signal } = selectedChatsFixture()
  const readSettings = store.getSettings
  store.getSettings = () => ({ ...readSettings(), deleteOrcaChatsWithWorkspace: false })
  const oldChats = new OldOrcaChats(store, signal, new ChatHistorySweepSchedule(store, signal))
  const preview = await oldChats.preview()
  expect(preview).not.toBeNull()
  vi.spyOn(Date, 'now').mockReturnValue(preview!.expiresAt)
  await expect(oldChats.delete(preview!.previewId, preview!.expiresAt + 60_000)).resolves.toEqual({
    status: 'expired'
  })
})

const folderChat = (
  sessionId: string,
  workspaceId: string,
  launchDirectory: string,
  createdAt: number
): AgentSessionRecord =>
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: narrow test fixture with the fields nativeChatWorkspaceFolder reads.
  ({
    sessionId,
    provider: 'claude',
    location: {
      executionHostId: LOCAL_EXECUTION_HOST_ID,
      wslDistro: null,
      workspaceId,
      workspaceKind: 'folder'
    },
    launchDirectory,
    lease: { claimStatus: 'released', unreconciled: false, handoffStage: null },
    createdAt,
    updatedAt: createdAt
  }) as unknown as AgentSessionRecord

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
  expect(host.mutations.removeStatus).toHaveBeenCalledWith([{ sessionId: 'swept', agent: 'codex' }])
})

it('sweeps deleted-bot native chats and transcripts while keeping live bots, kept folders, recent chats, and user folders', async () => {
  root = mkdtempSync(join(tmpdir(), 'orca-deleted-bot-chats-'))
  const botsRoot = join(root, 'bots')
  const [deletedBotHome, liveBotHome, pendingBotHome, keptFolderBotHome] = [
    'deleted-bot',
    'live-bot',
    'pending-bot',
    'kept-folder-bot'
  ].map((name) => join(botsRoot, name))
  const deletedUserFolder = join(root, 'projects', 'deleted-user-folder')
  mkdirSync(keptFolderBotHome, { recursive: true })
  mkdirSync(join(root, 'projects'), { recursive: true })

  const now = Date.parse('2026-06-01T12:00:00.000Z')
  const oldAt = now - WORKSPACE_CLEANUP_RULE_GRACE_MS - 60_000
  const recentAt = now - WORKSPACE_CLEANUP_RULE_GRACE_MS + 60_000
  const writeTranscript = (name: string, cwd: string) => {
    const file = join(root, name)
    writeFileSync(file, `${JSON.stringify({ cwd })}\n`)
    utimesSync(file, new Date(oldAt), new Date(oldAt))
    return file
  }
  const claudeTranscript = writeTranscript('deleted-bot-transcript.jsonl', deletedBotHome)
  const userTranscript = writeTranscript('user-folder-transcript.jsonl', deletedUserFolder)
  const liveBot = { id: 'bot-live', hostId: LOCAL_EXECUTION_HOST_ID, folder: 'live-bot' }
  const pendingBot = { id: 'bot-pending', hostId: LOCAL_EXECUTION_HOST_ID, folder: 'pending-bot' }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test double with the catalog methods the sweep reads.
  const store = {
    getSettings: () => ({ workspaceDir: join(root, 'workspaces'), nestWorkspaces: true }),
    getRepos: () => [],
    getFolderWorkspaces: () => [{ id: 'fw-live', folderPath: liveBotHome }],
    getBots: () => [liveBot],
    getBotsIncludingPending: () => [liveBot, pendingBot],
    getAllWorktreeMeta: () => ({}),
    getAllWorktreeMetaForHost: () => ({})
  } as unknown as RuntimeStore

  const forgotten: string[] = []
  const deletedTranscripts: string[] = []
  const scopePathsSeen: string[] = []
  const modifiedAt = new Date(oldAt).toISOString()
  const collect =
    <T>(out: string[], idOf: (item: T) => string) =>
    async (items: T[], allow: (item: T) => Promise<boolean>) => {
      for (const item of items) {
        if (await allow(item)) {
          out.push(idOf(item))
        }
      }
      return { deleted: out.length, failed: 0, freedBytes: 0 }
    }
  const session = (filePath: string, cwd: string) =>
    ({
      agent: 'claude',
      filePath,
      cwd,
      modifiedAt,
      executionHostId: LOCAL_EXECUTION_HOST_ID
    }) as const
  const swept = await sweepDeletedWorkspaceChatHistory({
    store,
    now,
    botsRoot,
    listNativeChats: () => [
      folderChat('deleted-bot-old', 'folder:fw-deleted', deletedBotHome, oldAt),
      folderChat('deleted-bot-recent', 'folder:fw-deleted', deletedBotHome, recentAt),
      folderChat('live-bot-old', 'folder:fw-live', liveBotHome, oldAt),
      folderChat('pending-bot-old', 'folder:fw-pending', pendingBotHome, oldAt),
      folderChat('kept-folder-old', 'folder:fw-kept', keptFolderBotHome, oldAt),
      folderChat('user-folder-old', 'folder:fw-user', deletedUserFolder, oldAt)
    ],
    forgetNativeChats: collect(forgotten, (chat) => chat.sessionId),
    listSessions: async (scopePaths) => {
      scopePathsSeen.push(...scopePaths)
      return [session(claudeTranscript, deletedBotHome), session(userTranscript, deletedUserFolder)]
    },
    deleteSessions: collect(deletedTranscripts, (target) => target.filePath),
    isEnabled: () => true,
    isOrcaChatsEnabled: () => true
  })

  expect([
    scopePathsSeen.includes(botsRoot),
    swept.orcaChats.deleted,
    swept.transcripts.deleted
  ]).toEqual([true, 1, 1])
  expect(forgotten).toEqual(['deleted-bot-old'])
  expect(deletedTranscripts).toEqual([claudeTranscript])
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
