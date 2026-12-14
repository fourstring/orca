import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { encodeAgentSessionRecord } from '../../shared/agent-session/lifecycle/records/agent-session-record-stored-form'
import {
  agentSessionLeaseFixture,
  agentSessionRecordFixture
} from '../../shared/agent-session/lifecycle/records/agent-session-record.test-fixture'
import { readDomainProviderHandleRows } from '../inline-chat/db-worker/inline-chat-domain-db-reader'
import { agentSessionTabIndexMayHold } from '../runtime/agent-session/records/agent-session-tab-index-holds'
import type { Repo } from '../../shared/repository/repo-types'
import type { RuntimeStore } from '../runtime/construction/runtime-store-contract'
import { applyAgentSessionStatusEvent } from '../../shared/agent-session/view/agent-session-status-snapshot-fold'
import type { AgentSessionStatusSummary } from '../../shared/agent-session/agent-session-wire'
import { LOCAL_EXECUTION_HOST_ID } from '../../shared/execution-host/execution-host'
import type { Project } from '../../shared/project/project-types'
import { usageLimitStops } from '../../shared/bots/bot-usage-limit-stop'
import {
  HOST_TEST_NOW as NOW,
  HOST_TEST_SESSION as LOOK
} from '../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import {
  createQueuedMessageTestRig,
  type QueuedMessageTestRig
} from '../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'
import { eventually } from '../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig-provider.test-fixture'
import { appendUsageLimitedTurn } from '../native-chat/agent-session-wire/host/testing/structured-agent-session-usage-limited-turn.test-fixture'
import { isUsageLimitChatOpen } from '../native-chat/agent-session-wire/recovery/structured-agent-session-usage-limit-disposition'
import { setStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import {
  captureStructuredSessionSurface,
  retireCapturedStructuredSessionSurface
} from '../runtime/agent-session/lifecycle/structured-agent-session-close'
import {
  openRawJournalDomainStore,
  withSeededCleanupHold
} from '../runtime/agent-session/records/agent-session-record-store-test-harness'
import { parseTrustedAgentSessionLocation } from '../runtime/agent-session/records/agent-session-workspace-attention'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import {
  closeStructuredSessionsForWorktree,
  createStructuredSweepProgress,
  retireStructuredSessionTabsForWorktree
} from '../runtime/workspaces/removal/structured-session-worktree-teardown'
import { workspaceCleanupCheckoutAliasKey } from '../workspaces/cleanup/workspace-cleanup-checkout-identity'
import {
  createBotUsageLimitHoldChecker,
  type BotUsageLimitHoldOutcome
} from '../workspaces/cleanup/workspace-cleanup-bot-usage-limit'
import type { OpenChatIndexStore } from '../workspaces/cleanup/workspace-cleanup-open-chat-index'
import { decideWorkspaceCleanups } from '../workspaces/cleanup/workspace-cleanup-removal-step'
import type { WorkspaceCleanupWorkspace } from '../workspaces/cleanup/workspace-cleanup-run-evidence'
import { supersededLimitedLooks } from './bot-look-around-failures'
import { closeSupersededLook } from './bot-superseded-look-close'

const RESET = NOW + 24 * 60 * 60_000
let rig: QueuedMessageTestRig | undefined
afterEach(async () => rig?.dispose())

it.each([true, false])(
  'a look a later finished look superseded leaves every reader without its stop (loaded: %s)',
  async (loaded) => {
    rig = await createQueuedMessageTestRig({
      usageLimitAutoContinue: {
        isEnabled: () => true,
        isWorkspaceAsleep: () => false,
        subscribe: () => () => {}
      }
    })
    const { host, store } = rig
    await eventually(() =>
      expect(host.collaboratorsForTests().sessions.get(LOOK)?.child?.phase).toBe('ready')
    )
    // A client's feed, folded as the desktop's and the phone's are.
    const feed = new Map<string, AgentSessionStatusSummary>()
    host.subscribeStatus({ id: 'reader', emit: (e) => void applyAgentSessionStatusEvent(feed, e) })
    // A look runs as a background chat, and its account's limit stops it.
    await host.setSessionTabVisibility(LOOK, false, undefined, { background: true })
    const { journal } = await host.conversation(LOOK)
    const fence = store.getRecord(LOOK)!.lease.runtimeFence
    await appendUsageLimitedTurn(journal, { fence, resetsAt: RESET })
    host.collaboratorsForTests().clientDelivery.publishStatus(LOOK)
    await eventually(() => expect(usageLimitStops(feed, NOW)).toHaveLength(1))
    expect((await host.readUsageLimitContinue(LOOK))?.state).toBe('scheduled')
    if (!loaded) {
      await host.close(LOOK, 'evict')
      expect(host.hasSession(LOOK)).toBe(false)
    }

    // The limit lifts early and a later look finishes.
    const runs = [
      {
        sessionId: LOOK,
        startedAt: 1,
        endedAt: 2,
        error: 'limit',
        usageLimited: { resetsAt: RESET }
      },
      { sessionId: 'look-2', startedAt: 3, endedAt: 4 }
    ]
    expect(supersededLimitedLooks(runs)).toEqual([LOOK])
    await closeSupersededLook(host, LOOK)

    await eventually(() => expect(usageLimitStops(feed, NOW)).toEqual([]))
    // Nor does Orca continue it at the reset: only open chats are.
    expect(isUsageLimitChatOpen(store, LOOK)).toBe(false)
  }
)

it('never closes or schedules usage-limit continuation for a purpose inline-chat background session', async () => {
  rig = await createQueuedMessageTestRig({
    attach: { purpose: 'inline-chat' },
    usageLimitAutoContinue: {
      isEnabled: () => true,
      isWorkspaceAsleep: () => false,
      subscribe: () => () => {}
    }
  })
  const { host, store } = rig
  await eventually(() =>
    expect(host.collaboratorsForTests().sessions.get(LOOK)?.child?.phase).toBe('ready')
  )
  await store.backfillBackgroundSessions(() => false)

  expect(store.isSessionInBackground(LOOK)).toBe(true)
  expect(isUsageLimitChatOpen(store, LOOK)).toBe(false)

  await closeSupersededLook(host, LOOK)

  expect(store.isSessionInBackground(LOOK)).toBe(true)
  expect(store.isSessionExplicitlyClosed(LOOK)).toBe(false)
  expect(host.reads.agentsStoppedByQuit()).toEqual([])

  // Worktree teardown stops the live child to release cwd locks while keeping background intact.
  setStructuredAgentSessionHost(host)
  try {
    const sessions = [{ sessionId: LOOK, agent: 'claude' as const }]
    const progress = createStructuredSweepProgress(sessions)
    // Prove the controlled clock keeps teardown deterministic even after 2027-01-15 (NOW + 10_001).
    const realDateNow = vi.spyOn(Date, 'now').mockReturnValue(NOW + 10_001)
    try {
      await closeStructuredSessionsForWorktree(progress, NOW + 10_000, { now: () => NOW })
    } finally {
      realDateNow.mockRestore()
    }
    await retireStructuredSessionTabsForWorktree(sessions)
    expect(progress.closed).toBe(1)
    expect(progress.unstopped).toEqual([])
    expect(host.hasSession(LOOK)).toBe(false)
    expect(store.isSessionInBackground(LOOK)).toBe(true)
    expect(store.isSessionExplicitlyClosed(LOOK)).toBe(false)
    expect(
      await retireCapturedStructuredSessionSurface(
        host,
        LOOK,
        captureStructuredSessionSurface(host, LOOK)
      )
    ).toEqual({ committed: false })
    expect(store.isSessionInBackground(LOOK)).toBe(true)
    expect(store.isSessionExplicitlyClosed(LOOK)).toBe(false)
  } finally {
    setStructuredAgentSessionHost(null)
  }
})

it('Stage 2 R5 P1-1: holds open WSL chat with mismatched execution wslDistro across aliases and project-override removal in checker and decideWorkspaceCleanups', async () => {
  const wslVariants = [
    '\\\\wsl$\\Ubuntu\\home\\user\\repo',
    '\\\\wsl.localhost\\Ubuntu\\home\\user\\repo',
    '//wsl.localhost/ubuntu/home/user/repo'
  ].map((path) => ({ worktreeId: `repo::${path}`, path }))
  const debianControl = {
    worktreeId: 'repo::\\\\wsl$\\Debian\\home\\user\\repo',
    path: '\\\\wsl$\\Debian\\home\\user\\repo'
  }
  const otherControl = { worktreeId: 'repo::C:/Repo/Other', path: 'C:/Repo/Other' }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: project fixture carrying localWindowsRuntimePreference override.
  const debianProject = {
    id: 'proj-wsl-debian',
    displayName: 'repo',
    sourceRepoIds: ['repo'],
    localWindowsRuntimePreference: { kind: 'wsl', distro: 'Debian' },
    createdAt: 0,
    updatedAt: 0
  } as unknown as Project
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: idle runtime stub for decideWorkspaceCleanups.
  const cleanupRuntime = {
    listTerminals: async () => ({ terminals: [], truncated: false }),
    getLocalProvider: () => ({ listProcesses: async () => [] })
  } as unknown as OrcaRuntimeService
  const cleanupNow = 10_000_000_000
  const makeCandidate = (
    variant: { worktreeId: string; path: string },
    repo: WorkspaceCleanupWorkspace['repo']
  ): WorkspaceCleanupWorkspace => ({
    ref: {
      worktreeId: variant.worktreeId,
      path: variant.path,
      repoId: repo.id,
      repoName: repo.displayName,
      displayName: 'feat',
      branch: 'feat'
    },
    repo,
    policy: {
      source: 'global',
      inactiveActionSupported: false,
      rules: {
        botWorkspaces: { enabled: false },
        merged: { enabled: true },
        unchanged: { enabled: false, afterDays: 14 },
        inactive: { enabled: false, afterDays: 30, action: 'delete' },
        automationRuns: { enabled: false },
        orchestrationWorkers: { enabled: false },
        keepWhen: 'uncommitted'
      }
    },
    input: {
      reasons: ['merged'],
      blockers: [],
      lastActivityAt: 0,
      git: { clean: true, upstreamAhead: 0, upstreamBehind: 0, checkedAt: cleanupNow }
    },
    paneAgentStates: new Map(),
    removing: false,
    identity: `id:${variant.worktreeId}`,
    folderSiblings: [],
    localFolderKey: null,
    findPairedHeldFolders: async () => new Set(),
    readPairedFolderChildren: async () => ({ complete: true, children: [] })
  })
  const shapes = [
    {
      name: 'healthy',
      expectedHold: 'waiting' as const,
      expectedCause: 'bot-work-active' as const,
      patch: (r: Record<string, unknown>) => r
    },
    {
      name: 'broken-chain',
      expectedHold: 'unverified' as const,
      expectedCause: 'bot-storage-unverified' as const,
      patch: (r: Record<string, unknown>) => ({ ...r, providerHandleChain: 'broken' })
    },
    {
      name: 'bad-fence',
      expectedHold: 'unverified' as const,
      expectedCause: 'bot-storage-unverified' as const,
      patch: (r: Record<string, unknown>) => ({
        ...r,
        lease: Object.assign({}, r.lease, { minimumNextFence: -1 })
      })
    }
  ]
  for (const withOverride of [true, false]) {
    for (const shape of shapes) {
      await withSeededCleanupHold(
        {
          name: `r5-p1-1-${withOverride ? 'ovr' : 'noovr'}-${shape.name}`,
          openInTab: true,
          projects: withOverride ? [debianProject] : [],
          variants: [...wslVariants, debianControl],
          mutate: (r) =>
            shape.patch({
              ...r,
              location: Object.assign({}, r.location, {
                workspaceId: 'repo::\\\\wsl$\\Ubuntu\\home\\user\\repo',
                workspaceKind: 'git-worktree',
                wslDistro: 'Debian'
              })
            })
        },
        async ({ checker, runtimeStore, repo, checkAll }) => {
          expect(await checkAll()).toEqual({
            outcomes: [shape.expectedHold, shape.expectedHold, shape.expectedHold, 'none'],
            other: 'none'
          })
          const verdicts = await decideWorkspaceCleanups(
            cleanupRuntime,
            [...wslVariants, debianControl, otherControl].map((v) => makeCandidate(v, repo)),
            cleanupNow,
            { store: runtimeStore, usageLimitChecker: checker }
          )
          expect(verdicts).toEqual([
            { action: 'keep', cause: shape.expectedCause, reason: 'merged' },
            { action: 'keep', cause: shape.expectedCause, reason: 'merged' },
            { action: 'keep', cause: shape.expectedCause, reason: 'merged' },
            { action: 'delete', reason: 'merged' },
            { action: 'delete', reason: 'merged' }
          ])
        }
      )
    }
  }
})

it('Stage 2 R5 P2-6: rejects non-UUID 36-char folder suffixes (36 hyphens, 36 a) as untrusted across healthy, broken-chain, and bad-fence records', async () => {
  const canonicalUuid = '12345678-1234-1234-1234-1234567890ab'
  const siblingUuid = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const badSuffixIds = [
    `repo::C:/Repo/X::workspace:${'-'.repeat(36)}`,
    `repo::C:/Repo/X::workspace:${'a'.repeat(36)}`
  ]
  const folderVariants = ['C:/Repo/X', 'C:\\Repo\\X', 'c:\\repo\\x'].map((path) => ({
    worktreeId: `repo::${path}::workspace:${canonicalUuid}`,
    path
  }))
  for (const workspaceId of badSuffixIds) {
    expect(
      parseTrustedAgentSessionLocation({
        executionHostId: LOCAL_EXECUTION_HOST_ID,
        workspaceId,
        workspaceKind: 'folder',
        wslDistro: null
      })
    ).toEqual({ kind: 'untrusted' })
    expect(
      workspaceCleanupCheckoutAliasKey(workspaceId, { hostId: LOCAL_EXECUTION_HOST_ID })
    ).not.toBe(
      workspaceCleanupCheckoutAliasKey(folderVariants[0]!.worktreeId, {
        hostId: LOCAL_EXECUTION_HOST_ID
      })
    )
  }
  const shapes = [
    (r: Record<string, unknown>) => r,
    (r: Record<string, unknown>) => ({ ...r, providerHandleChain: 'broken' }),
    (r: Record<string, unknown>) => ({
      ...r,
      lease: Object.assign({}, r.lease, { minimumNextFence: -1 })
    })
  ]
  for (const [si, patch] of shapes.entries()) {
    for (const [bi, workspaceId] of badSuffixIds.entries()) {
      await withSeededCleanupHold(
        {
          name: `r5-p2-6-${si}-${bi}`,
          openInTab: true,
          variants: folderVariants,
          mutate: (r) =>
            patch({
              ...r,
              location: Object.assign({}, r.location, { workspaceId, workspaceKind: 'folder' })
            })
        },
        async ({ checkAll }) => {
          const res = await checkAll()
          expect([...res.outcomes, res.other]).toEqual([
            'unverified',
            'unverified',
            'unverified',
            'unverified'
          ])
        }
      )
    }
  }
  await withSeededCleanupHold(
    {
      name: 'r5-p2-6-canonical-control',
      openInTab: true,
      variants: [
        ...folderVariants,
        { worktreeId: `repo::C:/Repo/X::workspace:${siblingUuid}`, path: 'C:/Repo/X' }
      ],
      mutate: (r) => ({
        ...r,
        location: Object.assign({}, r.location, {
          workspaceId: `repo::C:/Repo/X::workspace:${canonicalUuid}`,
          workspaceKind: 'folder'
        })
      })
    },
    async ({ checkAll }) => {
      const res = await checkAll()
      expect([...res.outcomes, res.other]).toEqual([
        'waiting',
        'waiting',
        'waiting',
        'none',
        'none'
      ])
    }
  )
})

const R6_UBUNTU_SPELLINGS = [
  '\\\\wsl$\\Ubuntu\\home\\user\\repo',
  '\\\\wsl.localhost\\Ubuntu\\home\\user\\repo',
  '//wsl.localhost/ubuntu/home/user/repo',
  '\\\\?\\UNC\\wsl$\\Ubuntu\\home\\user\\repo'
].map((path) => ({ worktreeId: `repo::${path}`, path }))
const R6_DEBIAN_CONTROL = {
  worktreeId: 'repo::\\\\wsl$\\Debian\\home\\user\\repo',
  path: '\\\\wsl$\\Debian\\home\\user\\repo'
}
const R6_OTHER_CONTROL = { worktreeId: 'repo::C:/Repo/Other', path: 'C:/Repo/Other' }
// oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: idle runtime stub for decideWorkspaceCleanups.
const R6_CLEANUP_RUNTIME = {
  listTerminals: async () => ({ terminals: [], truncated: false }),
  getLocalProvider: () => ({ listProcesses: async () => [] })
} as unknown as OrcaRuntimeService

function r6CleanupCandidate(
  variant: { worktreeId: string; path: string },
  repo: WorkspaceCleanupWorkspace['repo']
): WorkspaceCleanupWorkspace {
  return {
    ref: {
      worktreeId: variant.worktreeId,
      path: variant.path,
      repoId: repo.id,
      repoName: repo.displayName,
      displayName: 'feat',
      branch: 'feat'
    },
    repo,
    policy: {
      source: 'global',
      inactiveActionSupported: false,
      rules: {
        botWorkspaces: { enabled: false },
        merged: { enabled: true },
        unchanged: { enabled: false, afterDays: 14 },
        inactive: { enabled: false, afterDays: 30, action: 'delete' },
        automationRuns: { enabled: false },
        orchestrationWorkers: { enabled: false },
        keepWhen: 'uncommitted'
      }
    },
    input: {
      reasons: ['merged'],
      blockers: [],
      lastActivityAt: 0,
      git: { clean: true, upstreamAhead: 0, upstreamBehind: 0, checkedAt: 10_000_000_000 }
    },
    paneAgentStates: new Map(),
    removing: false,
    identity: `id:${variant.worktreeId}`,
    folderSiblings: [],
    localFolderKey: null,
    findPairedHeldFolders: async () => new Set(),
    readPairedFolderChildren: async () => ({ complete: true, children: [] })
  }
}

it('Stage 2 R6 P1-1: duplicate executionHostId or workspaceId in raw record_json produces unscoped unverified/keep holds across healthy, broken-chain, and bad-fence shapes', async () => {
  const shapes = [
    { name: 'healthy', patch: (r: Record<string, unknown>) => r },
    {
      name: 'broken-chain',
      patch: (r: Record<string, unknown>) => ({ ...r, providerHandleChain: 'broken' })
    },
    {
      name: 'bad-fence',
      patch: (r: Record<string, unknown>) => ({
        ...r,
        lease: Object.assign({}, r.lease, { minimumNextFence: -1 })
      })
    }
  ]
  const duplicates = [
    {
      name: 'dup-host',
      rewrite: (json: string) =>
        json.replace(
          '"executionHostId":"local"',
          '"executionHostId":"local","executionHostId":"ssh:server"'
        )
    },
    {
      name: 'dup-workspace',
      rewrite: (json: string) =>
        json.replace(
          '"workspaceId":"repo::\\\\\\\\wsl$\\\\Ubuntu\\\\home\\\\user\\\\repo"',
          '"workspaceId":"repo::\\\\\\\\wsl$\\\\Ubuntu\\\\home\\\\user\\\\repo","workspaceId":"repo::C:/Repo/Other"'
        )
    }
  ]
  const allTargets = [...R6_UBUNTU_SPELLINGS, R6_DEBIAN_CONTROL, R6_OTHER_CONTROL]
  for (const dup of duplicates) {
    for (const shape of shapes) {
      await withSeededCleanupHold(
        {
          name: `r6-p1-1-${dup.name}-${shape.name}`,
          openInTab: true,
          variants: [...R6_UBUNTU_SPELLINGS, R6_DEBIAN_CONTROL],
          mutate: (r) =>
            shape.patch({
              ...r,
              location: Object.assign({}, r.location, {
                workspaceId: 'repo::\\\\wsl$\\Ubuntu\\home\\user\\repo',
                workspaceKind: 'git-worktree',
                wslDistro: 'Ubuntu'
              })
            }),
          rawJson: (mutated) => {
            const base = JSON.stringify(mutated)
            const rewritten = dup.rewrite(base)
            expect(rewritten).not.toBe(base)
            return rewritten
          }
        },
        async ({ sessionId, store, checker, runtimeStore, repo, checkAll }) => {
          expect(store.isSessionUnreadable(sessionId)).toBe(true)
          expect(store.getRecord(sessionId)).toBeNull()
          expect(store.getConversation(sessionId)).toBeNull()
          expect(await checkAll()).toEqual({
            outcomes: ['unverified', 'unverified', 'unverified', 'unverified', 'unverified'],
            other: 'unverified'
          })
          const verdicts = await decideWorkspaceCleanups(
            R6_CLEANUP_RUNTIME,
            allTargets.map((v) => r6CleanupCandidate(v, repo)),
            10_000_000_000,
            { store: runtimeStore, usageLimitChecker: checker }
          )
          expect(verdicts).toEqual(
            allTargets.map(() => ({
              action: 'keep',
              cause: 'bot-storage-unverified',
              reason: 'merged'
            }))
          )
        }
      )
    }
  }
})

it('Stage 2 R6 P2-1: subscribed and raw scan fallback store views preserve scoped unreadable holds without global over-hold while keeping untrusted and stub fallbacks conservative', async () => {
  const makeFallbackView = (
    store: OpenChatIndexStore,
    mode: 'subscribed' | 'scan',
    withScopedApi: boolean
  ): OpenChatIndexStore => ({
    getRecord: (id) => store.getRecord(id),
    listVisibleSessionIds: () => store.listVisibleSessionIds(),
    listBackgroundSessionIds: () => store.listBackgroundSessionIds(),
    isSessionTabVisible: (id) => store.isSessionTabVisible(id),
    isSessionInBackground: (id) => store.isSessionInBackground(id),
    listWorkspaceSessions: (loc) => store.listWorkspaceSessions(loc),
    isSessionUnreadable: (id) => store.isSessionUnreadable?.(id) ?? false,
    ...(withScopedApi && store.hasUnreadableOpenHoldForWorkspace
      ? {
          hasUnreadableOpenHoldForWorkspace: (query, keyFn) =>
            store.hasUnreadableOpenHoldForWorkspace!(query, keyFn)
        }
      : {}),
    ...(mode === 'subscribed' && store.onRecordsChanged
      ? { onRecordsChanged: (listener) => store.onRecordsChanged!(listener) }
      : {})
  })
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: project fixture carrying localWindowsRuntimePreference override.
  const debianProject = {
    id: 'proj-wsl-debian-r6',
    displayName: 'repo',
    sourceRepoIds: ['repo'],
    localWindowsRuntimePreference: { kind: 'wsl', distro: 'Debian' },
    createdAt: 0,
    updatedAt: 0
  } as unknown as Project
  const wslTargets = [...R6_UBUNTU_SPELLINGS, R6_DEBIAN_CONTROL, R6_OTHER_CONTROL]
  for (const withOverride of [true, false]) {
    await withSeededCleanupHold(
      {
        name: `r6-p2-1-wsl-${withOverride ? 'ovr' : 'noovr'}`,
        openInTab: true,
        projects: withOverride ? [debianProject] : [],
        variants: [...R6_UBUNTU_SPELLINGS, R6_DEBIAN_CONTROL],
        mutate: (r) => ({
          ...r,
          lease: Object.assign({}, r.lease, { minimumNextFence: -1 }),
          location: Object.assign({}, r.location, {
            workspaceId: 'repo::\\\\wsl$\\Ubuntu\\home\\user\\repo',
            workspaceKind: 'git-worktree',
            wslDistro: 'Debian'
          })
        })
      },
      async ({ store, runtimeStore, repo }) => {
        for (const mode of ['subscribed', 'scan'] as const) {
          const fallbackChecker = createBotUsageLimitHoldChecker({
            store: runtimeStore,
            getHost: () => ({
              deps: { store: makeFallbackView(store, mode, true) },
              usageLimitContinue: { readCleanupUsageLimitWait: async () => 'waiting' }
            })
          })
          try {
            const outcomes: BotUsageLimitHoldOutcome[] = []
            for (const target of wslTargets) {
              outcomes.push(await fallbackChecker.checkWorkspace({ ...target, repo }))
            }
            expect(outcomes).toEqual([
              'unverified',
              'unverified',
              'unverified',
              'unverified',
              'none',
              'none'
            ])
            const verdicts = await decideWorkspaceCleanups(
              R6_CLEANUP_RUNTIME,
              wslTargets.map((v) => r6CleanupCandidate(v, repo)),
              10_000_000_000,
              { store: runtimeStore, usageLimitChecker: fallbackChecker }
            )
            expect(verdicts).toEqual([
              { action: 'keep', cause: 'bot-storage-unverified', reason: 'merged' },
              { action: 'keep', cause: 'bot-storage-unverified', reason: 'merged' },
              { action: 'keep', cause: 'bot-storage-unverified', reason: 'merged' },
              { action: 'keep', cause: 'bot-storage-unverified', reason: 'merged' },
              { action: 'delete', reason: 'merged' },
              { action: 'delete', reason: 'merged' }
            ])
          } finally {
            fallbackChecker.dispose()
          }
          // Without hasUnreadableOpenHoldForWorkspace, both fallbacks remain conservative ('unverified').
          const stubChecker = createBotUsageLimitHoldChecker({
            store: runtimeStore,
            getHost: () => ({
              deps: { store: makeFallbackView(store, mode, false) },
              usageLimitContinue: { readCleanupUsageLimitWait: async () => 'waiting' }
            })
          })
          try {
            expect(await stubChecker.checkWorkspace({ ...R6_OTHER_CONTROL, repo })).toBe(
              'unverified'
            )
          } finally {
            stubChecker.dispose()
          }
        }
      }
    )
  }

  // Canonical drive/folder instance with bad fence: scoped to own UUID, releasing sibling UUID and unrelated path.
  const ownUuid = '12345678-1234-1234-1234-1234567890ab'
  const siblingUuid = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const folderTargets = [
    ...['C:/Repo/X', 'C:\\Repo\\X', 'c:\\repo\\x'].map((path) => ({
      worktreeId: `repo::${path}::workspace:${ownUuid}`,
      path
    })),
    { worktreeId: `repo::C:/Repo/X::workspace:${siblingUuid}`, path: 'C:/Repo/X' },
    R6_OTHER_CONTROL
  ]
  await withSeededCleanupHold(
    {
      name: 'r6-p2-1-folder-scoped',
      openInTab: true,
      variants: folderTargets.slice(0, 4),
      mutate: (r) => ({
        ...r,
        lease: Object.assign({}, r.lease, { minimumNextFence: -1 }),
        location: Object.assign({}, r.location, {
          workspaceId: `repo::C:/Repo/X::workspace:${ownUuid}`,
          workspaceKind: 'folder',
          wslDistro: null
        })
      })
    },
    async ({ store, runtimeStore, repo }) => {
      for (const mode of ['subscribed', 'scan'] as const) {
        const checker = createBotUsageLimitHoldChecker({
          store: runtimeStore,
          getHost: () => ({
            deps: { store: makeFallbackView(store, mode, true) },
            usageLimitContinue: { readCleanupUsageLimitWait: async () => 'waiting' }
          })
        })
        try {
          const outcomes: BotUsageLimitHoldOutcome[] = []
          for (const target of folderTargets) {
            outcomes.push(await checker.checkWorkspace({ ...target, repo }))
          }
          expect(outcomes).toEqual(['unverified', 'unverified', 'unverified', 'none', 'none'])
        } finally {
          checker.dispose()
        }
      }
    }
  )

  // Readable record with untrusted location still returns global 'unverified' in both fallbacks.
  await withSeededCleanupHold(
    {
      name: 'r6-p2-1-untrusted-readable',
      openInTab: true,
      mutate: (r) => ({
        ...r,
        location: Object.assign({}, r.location, {
          workspaceId: 'repo::\\\\wsl$\\Ubuntu\\home\\user\\repo',
          workspaceKind: 'git-worktree',
          wslDistro: 'Ubuntu/subdir'
        })
      })
    },
    async ({ store, runtimeStore, repo }) => {
      for (const mode of ['subscribed', 'scan'] as const) {
        const checker = createBotUsageLimitHoldChecker({
          store: runtimeStore,
          getHost: () => ({
            deps: { store: makeFallbackView(store, mode, true) },
            usageLimitContinue: { readCleanupUsageLimitWait: async () => 'waiting' }
          })
        })
        try {
          expect(await checker.checkWorkspace({ ...R6_OTHER_CONTROL, repo })).toBe('unverified')
        } finally {
          checker.dispose()
        }
      }
    }
  )
})

it('Stage 1 R12 P1-1 & P1-2: invalid UTF-8 session_ids and NUL-corrupted tab rows hold unscoped unverified/keep without hijacking tabs onto other chats', async () => {
  const repo: Repo = {
    id: 'repo',
    path: 'C:/Repo',
    displayName: 'repo',
    badgeColor: '#000',
    addedAt: 0
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: minimal RuntimeStore for usage-limit checker.
  const runtimeStore = {
    getRepos: () => [repo],
    getSettings: () => ({}),
    getProjects: () => []
  } as unknown as RuntimeStore
  const allTargets = [...R6_UBUNTU_SPELLINGS, R6_DEBIAN_CONTROL, R6_OTHER_CONTROL]
  const keepAll = allTargets.map(() => ({
    action: 'keep',
    cause: 'bot-storage-unverified',
    reason: 'merged'
  }))
  const encodedFor = (sessionId: string, workspaceId: string, wslDistro: string | null) =>
    JSON.stringify(
      encodeAgentSessionRecord({
        ...agentSessionRecordFixture(agentSessionLeaseFixture({ sessionId })),
        sessionId,
        location: {
          executionHostId: LOCAL_EXECUTION_HOST_ID,
          wslDistro,
          workspaceId,
          workspaceKind: 'git-worktree'
        }
      })
    )
  const expectAllHeld = async (
    store: ReturnType<ReturnType<typeof openRawJournalDomainStore>['openStore']>
  ) => {
    const checker = createBotUsageLimitHoldChecker({
      store: runtimeStore,
      getHost: () => ({
        deps: { store },
        usageLimitContinue: {
          isSessionCachedOrLoaded: () => true,
          readCleanupUsageLimitWait: async () => 'waiting'
        }
      })
    })
    try {
      const outcomes: BotUsageLimitHoldOutcome[] = []
      for (const t of allTargets) {
        outcomes.push(await checker.checkWorkspace({ ...t, repo }))
      }
      expect(outcomes).toEqual(allTargets.map(() => 'unverified'))
      const verdicts = await decideWorkspaceCleanups(
        R6_CLEANUP_RUNTIME,
        allTargets.map((v) => r6CleanupCandidate(v, repo)),
        10_000_000_000,
        { store: runtimeStore, usageLimitChecker: checker }
      )
      expect(verdicts).toEqual(keepAll)
    } finally {
      checker.dispose()
    }
  }

  const ubuntuRec = encodedFor(
    '11111111-1111-4111-8111-111111111111',
    'repo::\\\\wsl$\\Ubuntu\\home\\user\\repo',
    'Ubuntu'
  )
  // P1-1: Invalid UTF-8 session_id (X'FFFE' and CAST(X'FFFE' AS TEXT)) fails closed everywhere.
  for (const expr of ["X'FFFE'", "CAST(X'FFFE' AS TEXT)"]) {
    const env = openRawJournalDomainStore([], 'orca-r12-p1-1-utf8-')
    try {
      const sql = `INSERT INTO agent_session_records (session_id, record_json) VALUES (${expr}, ?)`
      env.db.prepare(sql).run(ubuntuRec)
      const domainPath = join(env.root, 'agent-session-domain.db')
      expect(readDomainProviderHandleRows(domainPath).readable).toBe(false)
      const store = env.openStore()
      expect([store.holdsRecords(), store.listHeldSessionIds().length]).toEqual([true, 1])
      await expectAllHeld(store)
    } finally {
      env.close()
    }
  }

  // P1-2: Open tab-visible NUL-corrupted session_id holds unscoped and never hijacks closed chat A.
  const chatA = '22222222-2222-4222-8222-222222222222'
  const nulId = `${chatA}\0bad`
  for (const withClosedControl of [false, true]) {
    const env = openRawJournalDomainStore([], 'orca-r12-p1-2-tab-')
    try {
      const ins = env.db.prepare(
        'INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)'
      )
      if (withClosedControl) {
        ins.run(chatA, encodedFor(chatA, 'repo::C:/Repo/Other', null))
      }
      ins.run(nulId, encodedFor(chatA, 'repo::\\\\wsl$\\Ubuntu\\home\\user\\repo', 'Ubuntu'))
      const insTab = 'INSERT INTO agent_session_tabs (tab_id, session_id, position) VALUES (?,?,0)'
      env.db.prepare(insTab).run('tab-1', nulId)
      env.db.exec(
        "INSERT OR REPLACE INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','1')"
      )
      const store = env.openStore()
      expect([
        store.isSessionUnreadable(nulId),
        store.isSessionTabVisible(chatA),
        agentSessionTabIndexMayHold(env.db, 'unrelated-chat-1')
      ]).toEqual([true, false, true])
      await expectAllHeld(store)
    } finally {
      env.close()
    }
  }
})
