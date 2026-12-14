import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentSessionRecord } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import { encodeAgentSessionRecord } from '../../../../shared/agent-session/lifecycle/records/agent-session-record-stored-form'
import {
  agentSessionLeaseFixture,
  agentSessionRecordFixture
} from '../../../../shared/agent-session/lifecycle/records/agent-session-record.test-fixture'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import type { Repo } from '../../../../shared/repository/repo-types'
import {
  evaluateWorkspaceCleanup,
  WORKSPACE_CLEANUP_RULE_GRACE_MS
} from '../../../../shared/workspace-cleanup/workspace-cleanup-evaluation'
import { getDefaultWorkspaceCleanupRules } from '../../../../shared/workspace-cleanup/workspace-cleanup-policy'
import type { RuntimeWorktreePsSummary } from '../../../../shared/worktree/catalog/runtime-worktree-contracts'
import type { GitWorktreeInfo } from '../../../../shared/worktree/types'
import type * as WorkspaceCleanupActivityModule from '../../../ipc/workspace-cleanup/workspace-cleanup-activity'
import type * as WorkspaceCleanupGitEvidenceModule from '../../../ipc/workspace-cleanup/workspace-cleanup-git-evidence'
import { selectScannedWorkspaceCleanupWorktrees } from '../../../ipc/workspace-cleanup/workspace-cleanup-worktree-matching'
import { JOURNAL_DOMAIN_SCHEMA_001 } from '../../../native-chat/agent-session-journal/database/journal-domain-schema-001'
import type { JournalSqlDatabase } from '../../../native-chat/agent-session-journal/database/journal-sql-database'
import { loadAgentSessionStoreRows } from '../../../runtime/agent-session/records/agent-session-record-rows'
import { openRawJournalDomainStore } from '../../../runtime/agent-session/records/agent-session-record-store-test-harness'
import { AgentSessionRecordStore } from '../../../runtime/agent-session/records/agent-session-record-store'
import { assertAllCleanupViewsUnverified } from '../../../inline-chat/inline-chat-uncommitted-promoter.test-fixture'
import { encodeCleanupHoldRecord } from '../../../native-chat/agent-session-wire/host/testing/structured-agent-session-rest-test-rig.test-fixture'
import type { RuntimeStore } from '../../../runtime/construction/runtime-store-contract'
import type { OrcaRuntimeService } from '../../../runtime/orca-runtime'
import SyncDatabase from '../../../sqlite/sync-database'
import {
  createBotUsageLimitHoldChecker,
  type BotUsageLimitHoldHost
} from '../workspace-cleanup-bot-usage-limit'
import {
  matchWorkspaceCleanupWorktreesToTargets,
  workspaceCleanupCheckoutAliasKey
} from '../workspace-cleanup-checkout-identity'
import type { ResolvedWorktree } from '../../../runtime/workspaces/catalog/runtime-worktree-path-identity'
import { buildRuntimeWorktreePsSummaries } from '../../../runtime/workspaces/process-listing/runtime-worktree-ps-summaries'
import { removeWorkspacesForCleanup } from '../workspace-cleanup-removal-step'
import { collectWorkspaceCleanupWorkspaces } from '../workspace-cleanup-run-evidence'
import {
  forgetHostNativeChats,
  listHostNativeChats,
  nativeChatWorkspaceFolder
} from './deleted-workspace-native-chats'

const { listGitWorktreesMock, readGitEvidenceMock } = vi.hoisted(() => ({
  listGitWorktreesMock: vi.fn(),
  readGitEvidenceMock: vi.fn()
}))

vi.mock('../../../ipc/workspace-cleanup/workspace-cleanup-worktree-listing', () => ({
  listCleanupGitWorktrees: listGitWorktreesMock,
  handleRepoWorktreeListError: vi.fn()
}))

vi.mock('../../../ipc/workspace-cleanup/workspace-cleanup-git-evidence', async (importOriginal) => {
  const actual = await importOriginal<typeof WorkspaceCleanupGitEvidenceModule>()
  return { ...actual, readWorkspaceCleanupGitEvidence: readGitEvidenceMock }
})

vi.mock('../../../ipc/workspace-cleanup/workspace-cleanup-activity', async (importOriginal) => {
  const actual = await importOriginal<typeof WorkspaceCleanupActivityModule>()
  return {
    ...actual,
    resolveWorkspaceCleanupActivityWithTimeout: vi.fn(async (_route, worktree) => worktree)
  }
})

vi.mock('../../../ipc/workspace-cleanup/workspace-cleanup-pr-backfill', () => ({
  backfillWorkspaceCleanupPRCache: vi.fn(async () => {})
}))

const recordsById = vi.hoisted(() => new Map<string, AgentSessionRecord>())
const forgottenIds = vi.hoisted((): string[] => [])
const removedStatuses = vi.hoisted((): { sessionId: string; agent: string }[] => [])
const host = vi.hoisted(() => ({
  deps: {
    store: {
      readOnly: false,
      listRecords: () => [...recordsById.values()],
      listConversations: () => [],
      listWorkspaceSessions: () => ({ sessionIds: [], hasUnreadable: false }),
      listVisibleSessionIds: () => [],
      listBackgroundSessionIds: () => [],
      isSessionTabVisible: () => false,
      isSessionInBackground: () => false,
      isSessionExplicitlyClosed: () => true,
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

describe('Workspace cleanup identity, 1-to-1 evidence join, and unreadable-open holds (P1-6, P1-7, P1-8)', () => {
  const NOW = 1_800_000_000_000
  const OLD = NOW - 10 * 24 * 60 * 60 * 1000
  const cleanupTempDirs: string[] = []
  const makeTempDir = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    cleanupTempDirs.push(dir)
    return dir
  }
  const makeRepo = (id = 'repo'): Repo => ({
    id,
    path: 'C:/Repo',
    displayName: id,
    badgeColor: '#000',
    addedAt: OLD
  })
  const makeGitWorktree = (path: string, branch = 'refs/heads/feat/merged'): GitWorktreeInfo => ({
    path,
    head: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    branch,
    isBare: false,
    isMainWorktree: false
  })
  const makeSummary = (
    worktreeId: string,
    path: string,
    overrides: Partial<RuntimeWorktreePsSummary> = {}
  ): RuntimeWorktreePsSummary => ({
    worktreeId,
    repoId: 'repo',
    repo: 'repo',
    path,
    displayName: worktreeId,
    branch: 'refs/heads/feat/merged',
    isArchived: false,
    isMainWorktree: false,
    hasHostSidebarActivity: false,
    parentWorktreeId: null,
    childWorktreeIds: [],
    workspaceStatus: 'active',
    sortOrder: 0,
    linkedIssue: null,
    linkedPR: null,
    linkedLinearIssue: null,
    linkedGitLabMR: null,
    linkedGitLabIssue: null,
    comment: '',
    isPinned: false,
    isActive: false,
    unread: false,
    liveTerminalCount: 0,
    hasAttachedPty: false,
    lastOutputAt: null,
    preview: '',
    status: 'inactive',
    lastActivityAt: OLD,
    createdAt: OLD,
    agents: [],
    unverifiableTerminalCount: 0,
    ...overrides
  })
  const makeStoreAndRuntime = (repo: Repo, summaries: readonly RuntimeWorktreePsSummary[]) => {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: minimal RuntimeStore stub for collector/evaluator pipeline.
    const store = {
      getRepos: () => [repo],
      getRepo: (id: string) => (id === repo.id ? repo : undefined),
      getWorktreeMeta: () => undefined,
      getAllWorktreeMeta: () => ({}),
      getGitHubCache: () => ({ pr: {} }),
      getSettings: () => ({}),
      getWorkspaceCleanupConfig: () => ({}),
      getBots: () => [],
      getAutomations: () => [],
      getProjects: () => []
    } as unknown as RuntimeStore
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: minimal runtime stub for collector/evaluator pipeline.
    const runtime = {
      getWorktreePs: async () => ({ worktrees: [...summaries], truncated: false }),
      worktrees: { listPs: () => [...summaries] },
      prCache: { getAll: () => ({}) },
      getExistingOrchestrationDb: () => null,
      getExistingBotItemsStore: () => null,
      getExistingAutomationRunsStore: () => null,
      getClientUnsavedEditorWorktreeIds: () => []
    } as unknown as OrcaRuntimeService
    return { store, runtime }
  }
  const mergedGitEvidence = {
    clean: true,
    upstreamAhead: 0,
    upstreamBehind: 0,
    checkedAt: NOW,
    dirtyFileCount: 0,
    merge: { headInDefaultBranch: true, aheadOfDefault: 1 },
    atRiskLocalFiles: { count: 0, samplePaths: [], complete: true },
    blockers: []
  }

  afterEach(() => {
    listGitWorktreesMock.mockReset()
    readGitEvidenceMock.mockReset()
    for (const dir of cleanupTempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })

  it('P1-6: preserves 1-to-1 scan assignment in collectWorkspaceCleanupWorkspaces and never drops pinned blockers', async () => {
    const repo = makeRepo('repo')
    listGitWorktreesMock.mockResolvedValue({
      route: { kind: 'local', hostId: LOCAL_EXECUTION_HOST_ID },
      gitWorktrees: [makeGitWorktree('C:/Repo/X')]
    })
    readGitEvidenceMock.mockResolvedValue(mergedGitEvidence)
    const rules = { ...getDefaultWorkspaceCleanupRules(), merged: { enabled: true } }

    const unpinnedEnv = makeStoreAndRuntime(repo, [
      makeSummary('repo::C:/Repo/X', 'C:/Repo/X'),
      makeSummary('repo::c:\\repo\\x', 'c:\\repo\\x')
    ])
    const unpinnedCollected = await collectWorkspaceCleanupWorkspaces({
      store: unpinnedEnv.store,
      runtime: unpinnedEnv.runtime,
      globalRules: rules,
      now: NOW,
      readPairedFolderChildren: async () => ({ complete: true, children: [] })
    })
    expect(unpinnedCollected).toHaveLength(2)
    expect(
      evaluateWorkspaceCleanup(unpinnedCollected[0]!.input, unpinnedCollected[0]!.policy, NOW)
    ).toEqual({ action: 'delete', reason: 'merged' })
    expect(
      evaluateWorkspaceCleanup(unpinnedCollected[1]!.input, unpinnedCollected[1]!.policy, NOW)
        .action
    ).toBe('keep')
    expect(unpinnedCollected[1]!.input.blockers).toContain('git-status-error')

    const pinnedEnv = makeStoreAndRuntime(repo, [
      makeSummary('repo::C:/Repo/X', 'C:/Repo/X'),
      makeSummary('repo::c:\\repo\\x', 'c:\\repo\\x', { isPinned: true })
    ])
    const pinnedCollected = await collectWorkspaceCleanupWorkspaces({
      store: pinnedEnv.store,
      runtime: pinnedEnv.runtime,
      globalRules: rules,
      now: NOW,
      readPairedFolderChildren: async () => ({ complete: true, children: [] })
    })
    expect(pinnedCollected).toHaveLength(2)
    expect(
      evaluateWorkspaceCleanup(pinnedCollected[0]!.input, pinnedCollected[0]!.policy, NOW)
    ).toEqual({ action: 'delete', reason: 'merged' })
    expect(pinnedCollected[1]!.input.blockers).toContain('pinned')
    expect(
      evaluateWorkspaceCleanup(pinnedCollected[1]!.input, pinnedCollected[1]!.policy, NOW)
    ).toEqual({ action: 'keep', cause: 'pinned' })

    // Repro A (P1-2): pinned exact summary reserves Git candidate so an unpinned alias cannot steal it.
    const pinnedExactEnv = makeStoreAndRuntime(repo, [
      makeSummary('repo::C:/Repo/X', 'C:/Repo/X', { isPinned: true }),
      makeSummary('repo::c:\\repo\\x', 'c:\\repo\\x', { isPinned: false })
    ])
    const pinnedExactCollected = await collectWorkspaceCleanupWorkspaces({
      store: pinnedExactEnv.store,
      runtime: pinnedExactEnv.runtime,
      globalRules: rules,
      now: NOW,
      readPairedFolderChildren: async () => ({ complete: true, children: [] })
    })
    expect(pinnedExactCollected).toHaveLength(2)
    expect(pinnedExactCollected[0]!.input.blockers).toContain('pinned')
    expect(
      evaluateWorkspaceCleanup(pinnedExactCollected[0]!.input, pinnedExactCollected[0]!.policy, NOW)
    ).toEqual({ action: 'keep', cause: 'pinned' })
    expect(pinnedExactCollected[1]!.input.blockers).toContain('git-status-error')
    expect(
      evaluateWorkspaceCleanup(pinnedExactCollected[1]!.input, pinnedExactCollected[1]!.policy, NOW)
        .action
    ).toBe('keep')

    // Repro B (P1-2): recent exact summary excluded from inactive-only gitTargets still reserves its candidate.
    const defaultRules = getDefaultWorkspaceCleanupRules()
    const inactiveOnlyRules = {
      ...defaultRules,
      merged: { enabled: false },
      unchanged: { ...defaultRules.unchanged, enabled: false },
      automationRuns: { enabled: false },
      orchestrationWorkers: { enabled: false },
      botWorkspaces: { enabled: false },
      inactive: { enabled: true, afterDays: 7, action: 'archive' as const }
    }
    const recentExactEnv = makeStoreAndRuntime(repo, [
      makeSummary('repo::C:/Repo/X', 'C:/Repo/X', {
        lastActivityAt: NOW - 1_000,
        createdAt: NOW - 1_000
      }),
      makeSummary('repo::c:\\repo\\x', 'c:\\repo\\x', { lastActivityAt: OLD, createdAt: OLD })
    ])
    const recentExactCollected = await collectWorkspaceCleanupWorkspaces({
      store: recentExactEnv.store,
      runtime: recentExactEnv.runtime,
      globalRules: inactiveOnlyRules,
      now: NOW,
      readPairedFolderChildren: async () => ({ complete: true, children: [] })
    })
    expect(recentExactCollected).toHaveLength(2)
    expect(
      evaluateWorkspaceCleanup(
        recentExactCollected[0]!.input,
        { ...recentExactCollected[0]!.policy, inactiveActionSupported: true },
        NOW
      )
    ).toEqual({ action: 'keep', cause: 'waiting', waiting: { elapsedDays: 0, afterDays: 7 } })
    expect(recentExactCollected[1]!.input.blockers).toContain('git-status-error')
    expect(
      evaluateWorkspaceCleanup(
        recentExactCollected[1]!.input,
        { ...recentExactCollected[1]!.policy, inactiveActionSupported: true },
        NOW
      )
    ).toEqual({ action: 'keep', cause: 'git-unknown', reason: 'inactive' })

    // Repro C (P1-2): duplicate exact summaries [pinned, unpinned] and [unpinned, pinned] never steal evidence.
    for (const order of [
      [true, false],
      [false, true]
    ] as const) {
      const dupEnv = makeStoreAndRuntime(repo, [
        makeSummary('repo::C:/Repo/X', 'C:/Repo/X', { isPinned: order[0] }),
        makeSummary('repo::C:/Repo/X', 'C:/Repo/X', { isPinned: order[1] })
      ])
      const dupCollected = await collectWorkspaceCleanupWorkspaces({
        store: dupEnv.store,
        runtime: dupEnv.runtime,
        globalRules: rules,
        now: NOW,
        readPairedFolderChildren: async () => ({ complete: true, children: [] })
      })
      expect(dupCollected).toHaveLength(2)
      for (let i = 0; i < 2; i += 1) {
        const decision = evaluateWorkspaceCleanup(
          dupCollected[i]!.input,
          dupCollected[i]!.policy,
          NOW
        )
        if (order[i]) {
          expect(dupCollected[i]!.input.blockers).toContain('pinned')
          expect(decision).toEqual({ action: 'keep', cause: 'pinned' })
        } else {
          expect(dupCollected[i]!.input.blockers).toContain('git-status-error')
          expect(decision.action).toBe('keep')
        }
      }
    }
  })

  it('P1-7: separates WSL UNC aliases from unrelated Windows SMB UNC shares named wsl across selector, collector, and evaluator', async () => {
    const winOpts = { hostId: LOCAL_EXECUTION_HOST_ID, platform: 'win32' } as const
    const wslTarget = 'repo::\\\\wsl$\\Ubuntu\\home\\wt'
    const wslLocalhostAlias = 'repo::\\\\wsl.localhost\\ubuntu\\home\\wt'
    const smbShare = 'repo::\\\\wsl\\ubuntu\\home\\wt'

    expect(workspaceCleanupCheckoutAliasKey(wslTarget, winOpts)).not.toBe(
      workspaceCleanupCheckoutAliasKey(smbShare, winOpts)
    )
    expect(workspaceCleanupCheckoutAliasKey(wslTarget, winOpts)).toBe(
      workspaceCleanupCheckoutAliasKey(wslLocalhostAlias, winOpts)
    )
    expect(workspaceCleanupCheckoutAliasKey(wslTarget, winOpts)).not.toBe(
      workspaceCleanupCheckoutAliasKey('repo::\\\\wsl$\\Debian\\home\\wt', winOpts)
    )
    expect(workspaceCleanupCheckoutAliasKey(wslTarget, winOpts)).not.toBe(
      workspaceCleanupCheckoutAliasKey('repo::\\\\wsl$\\Ubuntu\\home\\Wt', winOpts)
    )
    expect(
      workspaceCleanupCheckoutAliasKey('repo::\\\\wsl$\\Ubuntu\\home\\\u00e9', winOpts)
    ).not.toBe(workspaceCleanupCheckoutAliasKey('repo::\\\\wsl$\\Ubuntu\\home\\e\u0301', winOpts))

    // Nit-2: extended-length Windows UNC/drive prefixes and mixed-slash SMB UNC stay in their proper namespaces.
    expect(
      workspaceCleanupCheckoutAliasKey('repo::\\\\?\\UNC\\wsl$\\Ubuntu\\home\\wt', winOpts)
    ).toBe(workspaceCleanupCheckoutAliasKey(wslTarget, winOpts))
    expect(
      workspaceCleanupCheckoutAliasKey('repo::\\\\?\\UNC\\wsl.localhost\\ubuntu\\home\\wt', winOpts)
    ).toBe(workspaceCleanupCheckoutAliasKey(wslTarget, winOpts))
    expect(
      workspaceCleanupCheckoutAliasKey('repo::\\\\?\\UNC\\wsl$\\Ubuntu\\home\\Wt', winOpts)
    ).not.toBe(workspaceCleanupCheckoutAliasKey(wslTarget, winOpts))
    expect(
      workspaceCleanupCheckoutAliasKey('repo::\\\\?\\UNC\\wsl\\ubuntu\\home\\wt', winOpts)
    ).toBe(workspaceCleanupCheckoutAliasKey(smbShare, winOpts))
    expect(
      workspaceCleanupCheckoutAliasKey('repo::\\\\?\\UNC\\wsl\\ubuntu\\home\\wt', winOpts)
    ).not.toBe(workspaceCleanupCheckoutAliasKey(wslTarget, winOpts))
    expect(workspaceCleanupCheckoutAliasKey('repo::\\\\?\\C:\\Repo\\X', winOpts)).toBe(
      workspaceCleanupCheckoutAliasKey('repo::C:/Repo/X', winOpts)
    )
    expect(workspaceCleanupCheckoutAliasKey('repo::\\\\server/share/wt', winOpts)).toBe(
      workspaceCleanupCheckoutAliasKey('repo::\\\\server\\share\\wt', winOpts)
    )
    expect(workspaceCleanupCheckoutAliasKey('repo::\\\\server/share/wt', winOpts)).toBe(
      workspaceCleanupCheckoutAliasKey('repo::\\\\?\\UNC\\server\\share\\wt', winOpts)
    )
    expect(workspaceCleanupCheckoutAliasKey('repo::\\\\server/share/wt', winOpts)).toBe(
      workspaceCleanupCheckoutAliasKey('repo:://server/share/wt', winOpts)
    )
    expect(workspaceCleanupCheckoutAliasKey('repo::\\\\wsl/ubuntu/home/wt', winOpts)).toBe(
      workspaceCleanupCheckoutAliasKey(smbShare, winOpts)
    )
    expect(workspaceCleanupCheckoutAliasKey('repo::\\\\wsl/ubuntu/home/wt', winOpts)).not.toBe(
      workspaceCleanupCheckoutAliasKey(wslTarget, winOpts)
    )

    expect([
      ...matchWorkspaceCleanupWorktreesToTargets(
        [smbShare],
        new Set([wslTarget]),
        winOpts
      ).entries()
    ]).toEqual([])
    expect([
      ...matchWorkspaceCleanupWorktreesToTargets(
        [wslLocalhostAlias],
        new Set([wslTarget]),
        winOpts
      ).entries()
    ]).toEqual([[wslLocalhostAlias, wslTarget]])

    const repo = makeRepo('repo')
    const { store, runtime } = makeStoreAndRuntime(repo, [
      makeSummary(wslTarget, '\\\\wsl$\\Ubuntu\\home\\wt')
    ])
    const selected = selectScannedWorkspaceCleanupWorktrees({
      store,
      repo,
      hostId: LOCAL_EXECUTION_HOST_ID,
      repoOwnerCount: 1,
      repoIsFolder: false,
      includeAllWorkspaces: false,
      scannedAt: NOW,
      gitWorktrees: [
        { gitWorktree: makeGitWorktree('\\\\wsl\\ubuntu\\home\\wt'), worktreeId: smbShare }
      ],
      targetWorktreeIds: new Set([wslTarget])
    })
    expect(selected.candidateWorktrees).toEqual([])

    listGitWorktreesMock.mockResolvedValue({
      route: { kind: 'local', hostId: LOCAL_EXECUTION_HOST_ID },
      gitWorktrees: [makeGitWorktree('\\\\wsl\\ubuntu\\home\\wt')]
    })
    readGitEvidenceMock.mockResolvedValue(mergedGitEvidence)
    const rules = { ...getDefaultWorkspaceCleanupRules(), merged: { enabled: true } }
    const collected = await collectWorkspaceCleanupWorkspaces({
      store,
      runtime,
      globalRules: rules,
      now: NOW,
      readPairedFolderChildren: async () => ({ complete: true, children: [] })
    })
    expect(collected).toHaveLength(1)
    expect(collected[0]!.input.blockers).toContain('git-status-error')
    expect(evaluateWorkspaceCleanup(collected[0]!.input, collected[0]!.policy, NOW).action).toBe(
      'keep'
    )
  })

  it('P1-8: holds on unreadable SQLite records without a conversation view (schemaVersion:999, broken chain, untrustworthy location) via real loader and AgentSessionRecordStore', async () => {
    const repo = makeRepo('repo')
    const variants = [
      { worktreeId: 'repo::C:/Repo/X', path: 'C:/Repo/X' },
      { worktreeId: 'repo::C:\\Repo\\X', path: 'C:\\Repo\\X' },
      { worktreeId: 'repo::c:\\repo\\x', path: 'c:\\repo\\x' }
    ]
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: minimal RuntimeStore for usage-limit checker.
    const runtimeStore = {
      getRepos: () => [repo],
      getSettings: () => ({}),
      getProjects: () => []
    } as unknown as RuntimeStore

    const runWithSeededRecord = async (
      name: string,
      mutateRecord: (encoded: Record<string, unknown>) => Record<string, unknown>,
      options: { openInTab?: boolean } = {}
    ) => {
      const openInTab = options.openInTab ?? true
      const dir = makeTempDir(`orca-p1-8-${name}-`)
      const dbPath = join(dir, 'agent-sessions.db')
      const sessionId = 'session-alpha-1'
      const lease = agentSessionLeaseFixture({ sessionId })
      const base = agentSessionRecordFixture(lease)
      const encoded = encodeAgentSessionRecord({
        ...base,
        sessionId,
        location: {
          executionHostId: LOCAL_EXECUTION_HOST_ID,
          wslDistro: null,
          workspaceId: 'repo::C:/Repo/X',
          workspaceKind: 'git-worktree'
        }
      })
      const mutated = mutateRecord({ ...encoded })
      const db = new SyncDatabase(dbPath)
      let loaded: ReturnType<typeof loadAgentSessionStoreRows>
      try {
        db.exec(JOURNAL_DOMAIN_SCHEMA_001)
        db.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)').run(
          sessionId,
          JSON.stringify(mutated)
        )
        if (openInTab) {
          db.prepare(
            'INSERT INTO agent_session_tabs (tab_id, session_id, position) VALUES (?, ?, 0)'
          ).run('tab-1', sessionId)
        }
        db.prepare(
          "INSERT OR REPLACE INTO agent_session_store_meta (key, value) VALUES ('session_tabs_recorded', '1')"
        ).run()
        db.prepare(
          "INSERT OR REPLACE INTO agent_session_store_meta (key, value) VALUES ('background_sessions_backfilled', '1')"
        ).run()
        loaded = loadAgentSessionStoreRows(db)
      } finally {
        db.close()
      }
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: journal stub supplies only stateDirectory and readOnly flag needed by AgentSessionRecordStore.open.
      const fakeJournal = {
        stateDirectory: dir,
        readOnly: false
      } as unknown as JournalSqlDatabase
      const store = AgentSessionRecordStore.open({
        journalDatabase: fakeJournal,
        records: loaded,
        hostId: 'host-1',
        legacySessionTabIds: []
      })
      const usageHost: BotUsageLimitHoldHost = {
        deps: { store },
        usageLimitContinue: {
          isSessionCachedOrLoaded: () => true,
          readCleanupUsageLimitWait: async () => 'waiting'
        }
      }
      const checker = createBotUsageLimitHoldChecker({
        store: runtimeStore,
        getHost: () => usageHost
      })
      try {
        const outcomes: string[] = []
        for (const variant of variants) {
          outcomes.push(await checker.checkWorkspace({ ...variant, repo }))
        }
        const otherWorkspace = await checker.checkWorkspace({
          worktreeId: 'repo::C:/Repo/Other',
          path: 'C:/Repo/Other',
          repo
        })
        return { outcomes, otherWorkspace }
      } finally {
        checker.dispose()
      }
    }

    const healthy = await runWithSeededRecord('healthy', (rec) => rec)
    expect(healthy.outcomes).toEqual(['waiting', 'waiting', 'waiting'])
    expect(healthy.otherWorkspace).toBe('none')

    const badLease = await runWithSeededRecord('bad-lease', (rec) => ({
      ...rec,
      lease: Object.assign({}, rec.lease, { minimumNextFence: -1 })
    }))
    expect(badLease.outcomes).toEqual(['unverified', 'unverified', 'unverified'])

    const futureSchema = await runWithSeededRecord('schema-999', (rec) => ({
      ...rec,
      schemaVersion: 999
    }))
    expect(futureSchema.outcomes).toEqual(['unverified', 'unverified', 'unverified'])

    const brokenChain = await runWithSeededRecord('broken-chain', (rec) => ({
      ...rec,
      providerHandleChain: 'broken'
    }))
    expect(brokenChain.outcomes).toEqual(['unverified', 'unverified', 'unverified'])
    expect(brokenChain.otherWorkspace).toBe('none')

    const badLocation = await runWithSeededRecord('bad-location', (rec) => ({
      ...rec,
      location: { executionHostId: 'not-a-host', wslDistro: null, workspaceId: 'repo::C:/Repo/X' }
    }))
    expect(badLocation.outcomes).toEqual(['unverified', 'unverified', 'unverified'])
    expect(badLocation.otherWorkspace).toBe('unverified')

    // Nit-1 control: legitimately closed and backfilled unreadable records release cleanly to 'none'.
    const closedBrokenChain = await runWithSeededRecord(
      'closed-broken-chain',
      (rec) => ({ ...rec, providerHandleChain: 'broken' }),
      { openInTab: false }
    )
    expect(closedBrokenChain.outcomes).toEqual(['none', 'none', 'none'])
    expect(closedBrokenChain.otherWorkspace).toBe('none')
  })

  it('P1-6: single-workspace removal recheck preserves competing pinned, unpinned, and exact summaries from buildRuntimeWorktreePsSummaries', async () => {
    const repo = makeRepo('repo')
    const gitWorktree = makeGitWorktree('C:/Repo/X')
    const rules = { ...getDefaultWorkspaceCleanupRules(), merged: { enabled: true } }
    const makeResolved = (id: string, worktreePath: string): ResolvedWorktree =>
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: resolved worktree fixture fields read by buildRuntimeWorktreePsSummaries.
      ({
        id,
        repoId: repo.id,
        path: worktreePath,
        branch: 'refs/heads/feat',
        head: 'abc123',
        isBare: false,
        isMainWorktree: false,
        displayName: 'feat',
        comment: '',
        linkedIssue: null,
        linkedPR: null,
        isArchived: false,
        isUnread: false,
        isPinned: false,
        sortOrder: 0,
        lastActivityAt: OLD,
        parentWorktreeId: null,
        childWorktreeIds: [],
        lineage: null
      }) as unknown as ResolvedWorktree

    const runVariant = async (
      competitor: { id: string; path: string; isPinned: boolean } | null
    ) => {
      const resolvedWorktrees: ResolvedWorktree[] = [
        makeResolved('repo::c:\\repo\\x', 'c:\\repo\\x')
      ]
      const metaById: Record<string, { worktreeId: string; isPinned?: boolean }> = {}
      const removeManagedWorktree = vi.fn(async () => ({ removed: true }))
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: minimal RuntimeStore for buildRuntimeWorktreePsSummaries + removeWorkspacesForCleanup.
      const store = {
        getRepos: () => [repo],
        getRepo: (id: string) => (id === repo.id ? repo : undefined),
        getSettings: () => ({}),
        getGitHubCache: () => ({ pr: {} }),
        getWorktreeMeta: (id: string) => metaById[id],
        getAllWorktreeMeta: () => metaById,
        getFolderWorkspaces: () => [],
        getProjectGroups: () => [],
        getBots: () => [],
        getAllWorkspaceLineage: () => ({}),
        getAllWorktreeLineage: () => ({}),
        getAllCrossStoreWorkspaceLineage: () => ({}),
        getWorkspaceSession: () => ({ openFilesByWorktree: {} }),
        listAutomations: () => [],
        listAutomationRuns: () => []
      } as unknown as RuntimeStore
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: runtime stub invoking real buildRuntimeWorktreePsSummaries.
      const runtime = {
        getExistingOrchestrationDb: () => null,
        getWorktreePs: async (_limit: number, _a: boolean, _b: boolean, worktreeId?: string) => {
          const map = buildRuntimeWorktreePsSummaries({
            store,
            resolvedWorktrees,
            platformByRepoId: new Map([[repo.id, 'win32']]),
            worktreeId
          })
          return { worktrees: [...map.values()], totalCount: map.size, truncated: false }
        },
        getConnectedPairedServers: () => [],
        listConnectedClientSessions: () => [],
        listTerminals: async () => ({ terminals: [], truncated: false }),
        getLocalProvider: () => ({ listProcesses: async () => [] }),
        workspaceLifecycle: null,
        removeManagedWorktree
      } as unknown as OrcaRuntimeService

      listGitWorktreesMock.mockResolvedValue({
        route: { kind: 'local', hostId: LOCAL_EXECUTION_HOST_ID },
        gitWorktrees: [gitWorktree]
      })
      readGitEvidenceMock.mockResolvedValue(mergedGitEvidence)
      const initial = await collectWorkspaceCleanupWorkspaces({
        store,
        runtime,
        globalRules: rules,
        now: NOW,
        readPairedFolderChildren: async () => ({ complete: true, children: [] })
      })
      if (competitor) {
        resolvedWorktrees.push(makeResolved(competitor.id, competitor.path))
        if (competitor.isPinned) {
          metaById[competitor.id] = { worktreeId: competitor.id, isPinned: true }
        }
      }
      const results = await removeWorkspacesForCleanup({
        runtime,
        store,
        globalRules: () => rules,
        removals: [{ workspace: initial[0]!, ref: initial[0]!.ref.worktreeId, reason: 'merged' }],
        now: () => NOW
      })
      return { initial, results, removeCalls: removeManagedWorktree.mock.calls.length }
    }

    for (const competitor of [
      { id: 'repo::C:/Repo/x', path: 'C:/Repo/x', isPinned: true },
      { id: 'repo::C:/Repo/x', path: 'C:/Repo/x', isPinned: false },
      { id: 'repo::C:/Repo/X', path: 'C:/Repo/X', isPinned: false }
    ]) {
      const res = await runVariant(competitor)
      expect(
        evaluateWorkspaceCleanup(res.initial[0]!.input, res.initial[0]!.policy, NOW).action
      ).toBe('delete')
      expect(res.removeCalls).toBe(0)
      expect(res.results[0]?.outcome).toMatchObject({
        outcome: 'kept',
        keepCause: 'no-rule-matched',
        keptOnRecheck: true
      })
    }

    const uniqueControl = await runVariant(null)
    expect(uniqueControl.removeCalls).toBe(1)
    expect(uniqueControl.results[0]?.outcome).toMatchObject({
      outcome: 'removed',
      reason: 'merged'
    })
  })

  it('Stage 1 R13 P1-2: invalid UTF-8 or NULL session_id rows fail closed on recorded and backfilled tab DBs with or without a dangling tab', async () => {
    const innerId = '11111111-1111-4111-8111-111111111111'
    const ubuntuRec = encodeCleanupHoldRecord(
      innerId,
      'repo::\\\\wsl$\\Ubuntu\\home\\user\\repo',
      'Ubuntu'
    )
    for (const expr of ["X'FFFE'", "CAST(X'FFFE' AS TEXT)", 'NULL']) {
      for (const danglingTab of [false, true]) {
        const env = openRawJournalDomainStore([], 'orca-r13-p1-2-')
        try {
          env.db
            .prepare(
              `INSERT INTO agent_session_records (session_id, record_json) VALUES (${expr}, ?)`
            )
            .run(ubuntuRec)
          if (danglingTab) {
            env.db
              .prepare(
                'INSERT INTO agent_session_tabs (tab_id, session_id, position) VALUES (?,?,0)'
              )
              .run('tab-1', innerId)
          }
          env.db.exec(
            "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','1')"
          )
          await assertAllCleanupViewsUnverified(env.openStore())
        } finally {
          env.close()
        }
      }
    }
  })
})
