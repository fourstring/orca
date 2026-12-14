import { afterEach, expect, it, vi } from 'vitest'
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
import { withSeededCleanupHold } from '../runtime/agent-session/records/agent-session-record-store-test-harness'
import { parseTrustedAgentSessionLocation } from '../runtime/agent-session/records/agent-session-workspace-attention'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import {
  closeStructuredSessionsForWorktree,
  createStructuredSweepProgress,
  retireStructuredSessionTabsForWorktree
} from '../runtime/workspaces/removal/structured-session-worktree-teardown'
import { workspaceCleanupCheckoutAliasKey } from '../workspaces/cleanup/workspace-cleanup-checkout-identity'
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
