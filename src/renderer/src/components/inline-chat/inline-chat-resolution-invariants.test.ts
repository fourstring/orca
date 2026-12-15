import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  LOCAL_EXECUTION_HOST_ID,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import type {
  ResolvedInlineAnchor,
  ResolveInlineChatsForFileResult
} from '../../../../shared/inline-chat/inline-chat-types'
import type { InlineChatEligibilityStoreState } from '@/components/editor/agent-selection/inline-chat-selection-eligibility'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { createInlineChatResolutionActions } from '@/store/slices/inline-chat/inline-chat-resolution-actions'
import { InlineChatResolutionQueue } from '@/store/slices/inline-chat/inline-chat-resolution-queue'
import {
  buildInlineChatFileResolutionKey,
  parseInlineChatFileResolutionKeyOptions,
  resolveFloatingWindowResolutionTarget
} from '@/store/slices/inline-chat/inline-chat-store-keys'
import type {
  InlineChatFileResolutionEntry,
  InlineChatFileResolutionRequest,
  InlineChatFloatingThreadWindowState
} from '@/store/slices/inline-chat/inline-chat-store-types'
import { makeWorktree } from '@/store/slices/worktrees/worktree.test-fixture'
import type { AppState } from '@/store/types'
import {
  awaitFinalSharedInlineChatOutcome,
  claimSharedInlineChatConsumer,
  clearInlineChatLoadCoordinatorForTests
} from './inline-chat-drawer-load-coordinator'
import { resolveMonacoInlineChatTarget } from './inline-chat-drawer-rename-paths'
import {
  doesFloatingWindowMatchMonacoTarget,
  readControlledMonacoActiveAnchorId
} from './use-inline-chat-drawer-requests'

type Deferred<T> = {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
  readonly reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

type PendingTransportCall = {
  readonly filePath: string
  readonly workingTreeOldPath?: string
  readonly includeNonAncestorUnanchored?: boolean
  readonly deferred: Deferred<ResolveInlineChatsForFileResult>
}

const pendingCalls: PendingTransportCall[] = []

vi.mock('@/runtime/inline-chat/inline-chat-rpc-client', () => ({
  resolveInlineChatsForFile: (params: {
    filePath: string
    workingTreeOldPath?: string
    includeNonAncestorUnanchored?: boolean
  }) => {
    const deferred = createDeferred<ResolveInlineChatsForFileResult>()
    pendingCalls.push({
      filePath: params.filePath,
      workingTreeOldPath: params.workingTreeOldPath,
      includeNonAncestorUnanchored: params.includeNonAncestorUnanchored,
      deferred
    })
    return deferred.promise
  }
}))

const REPO_KEY = 'repo:invariants'
const HEAD_SHA = '1'.repeat(40)

function makeResult(anchorIds: readonly string[], line = 2): ResolveInlineChatsForFileResult {
  const anchored: ResolvedInlineAnchor[] = anchorIds.map((anchorId) => ({
    anchorId,
    anchorKind: 'commit',
    uncommittedSource: null,
    originCommitSha: HEAD_SHA,
    originCommitSubject: 'seed',
    originCommitTimestamp: 1_760_000_000_000,
    baseCommitSha: null,
    anchorFilePath: 'src/target.ts',
    originalRange: { startLine: line, startCol: 1, endLine: line, endCol: 7 },
    selectedRawText: `line-${line}`,
    selectedVisibleText: null,
    visibleTextOccurrence: null,
    mdBlockStartLine: null,
    mdBlockEndLine: null,
    isFromHistoricalCommit: false,
    isAncestorCommit: true,
    resolution: {
      kind: 'anchored',
      currentStartLine: line,
      currentStartCol: 1,
      currentEndLine: line,
      currentEndCol: 7
    },
    threads: []
  }))
  return {
    repoIdentity: { kind: 'git', repoCommonDirKey: REPO_KEY, remoteKeys: [] },
    anchored,
    unanchored: [],
    hasHiddenNonAncestorUnanchored: false,
    renameLimitExceeded: false,
    renameLookupTimedOut: false
  }
}

function createRealResolutionHarness() {
  type StoreSet = Parameters<typeof createInlineChatResolutionActions>[0]
  type ResolutionSliceState = Pick<
    AppState,
    'inlineChatFileResolutions' | 'inlineChatFloatingWindow'
  >
  const state: ResolutionSliceState = {
    inlineChatFileResolutions: {},
    inlineChatFloatingWindow: null
  }
  const listeners = new Set<() => void>()
  const set: StoreSet = (updater) => {
    const current: AppState = Object.assign(Object.create(null), state)
    const patch = typeof updater === 'function' ? updater(current) : updater
    if (patch && patch !== current) {
      if ('inlineChatFileResolutions' in patch && patch.inlineChatFileResolutions) {
        state.inlineChatFileResolutions = patch.inlineChatFileResolutions
      }
      if ('inlineChatFloatingWindow' in patch) {
        state.inlineChatFloatingWindow = patch.inlineChatFloatingWindow ?? null
      }
      for (const listener of Array.from(listeners)) {
        listener()
      }
    }
  }
  let actions!: ReturnType<typeof createInlineChatResolutionActions>
  const queue = new InlineChatResolutionQueue({
    onTriggerDebouncedResolve: async (resolutionKey) => {
      const entry = state.inlineChatFileResolutions[resolutionKey]
      if (entry) {
        await actions.resolveInlineChatFile(entry.request, { background: true })
      }
    }
  })
  actions = createInlineChatResolutionActions(set, queue)

  return {
    actions,
    getEntry: (key: string): InlineChatFileResolutionEntry | undefined =>
      state.inlineChatFileResolutions[key],
    getFloatingWindow: () => state.inlineChatFloatingWindow,
    setFloatingWindow: (win: AppState['inlineChatFloatingWindow']) => {
      state.inlineChatFloatingWindow = win
    },
    subscribeKey: (key: string, listener: () => void): (() => void) => {
      let prev = state.inlineChatFileResolutions[key]
      const onChange = (): void => {
        const next = state.inlineChatFileResolutions[key]
        if (next !== prev) {
          prev = next
          listener()
        }
      }
      listeners.add(onChange)
      return () => {
        listeners.delete(onChange)
      }
    }
  }
}

function makeRequest(filePath: string): InlineChatFileResolutionRequest {
  return {
    hostId: 'local',
    worktree: '/repo/wt-1',
    filePath,
    viewTarget: { kind: 'working-tree', headSha: HEAD_SHA },
    includeNonAncestorUnanchored: false
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve()
  }
}

describe('inline-chat production queue, actions, and coordinator invariants', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    pendingCalls.length = 0
    clearInlineChatLoadCoordinatorForTests()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('reconciles cold and cached in-flight reconnect invalidations without reinstating deleted rows or refreshing inactive keys', async () => {
    const harness = createRealResolutionHarness()

    // Warm an inactive file A so it sits cached in the same repo.
    const reqA = makeRequest('src/a.ts')
    const keyA = buildInlineChatFileResolutionKey(reqA)
    const warmA = harness.actions.resolveInlineChatFile(reqA)
    pendingCalls.shift()!.deferred.resolve(makeResult(['a-row'], 1))
    await warmA

    // 1) Cold in-flight resolve of B interrupted by lazy reconnect invalidation after remote delete.
    const reqB = makeRequest('src/b.ts')
    const keyB = buildInlineChatFileResolutionKey(reqB)
    const consumerB = claimSharedInlineChatConsumer({
      key: keyB,
      resolveFn: harness.actions.resolveInlineChatFile
    })
    const coldOutcome = consumerB.ensureInFlightOutcome({
      request: reqB,
      origin: 'initial',
      baselineDescriptor: 'sig-b',
      getStoreEntry: () => harness.getEntry(keyB),
      subscribeStoreEntry: (listener) => harness.subscribeKey(keyB, listener)
    })
    const coldFinal = awaitFinalSharedInlineChatOutcome(coldOutcome, () => true)
    const preReconnectCold = pendingCalls.shift()!

    harness.actions.invalidateInlineChatRepo('local', REPO_KEY, { refreshLoaded: false })
    // Inactive file A becomes lazily stale without launching a transport call.
    expect(harness.getEntry(keyA)?.stale).toBe(true)
    expect(pendingCalls.some((call) => call.filePath === 'src/a.ts')).toBe(false)

    // Pre-reconnect cold response carrying deleted row 'lost' must not commit; successor reconciles once.
    preReconnectCold.deferred.resolve(makeResult(['lost'], 2))
    await flushMicrotasks()
    expect(pendingCalls.some((call) => call.filePath === 'src/b.ts')).toBe(true)
    expect(harness.getEntry(keyB)?.result).toBeNull()

    pendingCalls.shift()!.deferred.resolve(makeResult([], 2))
    const settledCold = await coldFinal
    expect(settledCold?.status).toBe('succeeded')
    expect(harness.getEntry(keyB)?.stale).toBe(false)
    expect(harness.getEntry(keyB)?.result?.anchored).toEqual([])
    consumerB.release()

    // 2) Cached refresh in-flight (already ready + stale:true) interrupted by lazy reconnect invalidation.
    const reqC = makeRequest('src/c.ts')
    const keyC = buildInlineChatFileResolutionKey(reqC)
    const consumerC1 = claimSharedInlineChatConsumer({
      key: keyC,
      resolveFn: harness.actions.resolveInlineChatFile
    })
    const consumerC2 = claimSharedInlineChatConsumer({
      key: keyC,
      resolveFn: harness.actions.resolveInlineChatFile
    })
    const seedC = consumerC1.ensureInFlightOutcome({
      request: reqC,
      origin: 'initial',
      baselineDescriptor: 'sig-c',
      getStoreEntry: () => harness.getEntry(keyC),
      subscribeStoreEntry: (listener) => harness.subscribeKey(keyC, listener)
    })
    pendingCalls.shift()!.deferred.resolve(makeResult(['lost-cached'], 2))
    await seedC

    const cachedRefresh = consumerC1.ensureInFlightOutcome({
      request: reqC,
      force: true,
      forceKey: 'refresh:1',
      origin: 'refresh',
      baselineDescriptor: 'sig-c',
      getStoreEntry: () => harness.getEntry(keyC),
      subscribeStoreEntry: (listener) => harness.subscribeKey(keyC, listener)
    })
    const cachedFinal = awaitFinalSharedInlineChatOutcome(cachedRefresh, () => true)
    const preReconnectCached = pendingCalls.shift()!
    expect(harness.getEntry(keyC)?.stale).toBe(true)

    // Initiator split pane unmounts while sibling survives; reconnect arrives while refresh is in flight.
    consumerC1.release()
    harness.actions.invalidateInlineChatRepo('local', REPO_KEY, { refreshLoaded: false })
    preReconnectCached.deferred.resolve(makeResult(['lost-cached'], 2))

    await flushMicrotasks()
    expect(pendingCalls.some((call) => call.filePath === 'src/c.ts')).toBe(true)
    expect(harness.getEntry(keyC)?.stale).toBe(true)

    pendingCalls.shift()!.deferred.resolve(makeResult([], 2))
    const settledCached = await cachedFinal
    expect(settledCached?.status).toBe('succeeded')
    expect(harness.getEntry(keyC)?.stale).toBe(false)
    expect(harness.getEntry(keyC)?.result?.anchored).toEqual([])
    expect(pendingCalls.some((call) => call.filePath === 'src/a.ts')).toBe(false)
    consumerC2.release()
  })

  it('follows a live subscription replacement generation to settlement without false failure and preserves genuine errors', async () => {
    const harness = createRealResolutionHarness()
    const req = makeRequest('src/d.ts')
    const key = buildInlineChatFileResolutionKey(req)
    const consumer = claimSharedInlineChatConsumer({
      key,
      resolveFn: harness.actions.resolveInlineChatFile
    })

    // Seed initial resolved entry so toggle refresh starts against cached data.
    const initial = consumer.ensureInFlightOutcome({
      request: req,
      origin: 'initial',
      baselineDescriptor: 'sig-d',
      getStoreEntry: () => harness.getEntry(key),
      subscribeStoreEntry: (listener) => harness.subscribeKey(key, listener)
    })
    pendingCalls.shift()!.deferred.resolve(makeResult(['ok'], 2))
    await initial

    // Toggle refresh starts G1; live subscription invalidation schedules replacement G2 via real queue.
    const toggleOutcome = consumer.ensureInFlightOutcome({
      request: req,
      force: true,
      forceKey: 'refresh:toggle',
      origin: 'refresh',
      baselineDescriptor: 'sig-d',
      getStoreEntry: () => harness.getEntry(key),
      subscribeStoreEntry: (listener) => harness.subscribeKey(key, listener)
    })
    const g1 = pendingCalls.shift()!
    harness.actions.invalidateInlineChatRepo('local', REPO_KEY, { refreshLoaded: true })
    vi.advanceTimersByTime(120)
    const g2 = pendingCalls.shift()!

    // G1 settles first while G2 is still pending; coordinator must follow G2 rather than failing.
    let settledEarly = false
    void toggleOutcome.then(() => {
      settledEarly = true
    })
    g1.deferred.resolve(makeResult(['ok'], 2))
    await Promise.resolve()
    await Promise.resolve()
    expect(settledEarly).toBe(false)

    // G2 succeeds with L3: awaited outcome resolves succeeded with L3 and clean ready state.
    g2.deferred.resolve(makeResult(['ok'], 3))
    const finalOutcome = await awaitFinalSharedInlineChatOutcome(toggleOutcome, () => true)
    expect(finalOutcome?.status).toBe('succeeded')
    expect(finalOutcome?.result?.anchored[0].resolution).toMatchObject({
      kind: 'anchored',
      currentStartLine: 3
    })
    expect(harness.getEntry(key)?.stale).toBe(false)

    // Genuine error on a replacement generation must still settle failed and expose store error.
    const errToggle = consumer.ensureInFlightOutcome({
      request: req,
      force: true,
      forceKey: 'refresh:err',
      origin: 'refresh',
      baselineDescriptor: 'sig-d',
      getStoreEntry: () => harness.getEntry(key),
      subscribeStoreEntry: (listener) => harness.subscribeKey(key, listener)
    })
    const g3 = pendingCalls.shift()!
    harness.actions.invalidateInlineChatRepo('local', REPO_KEY, { refreshLoaded: true })
    vi.advanceTimersByTime(120)
    const g4 = pendingCalls.shift()!
    g3.deferred.resolve(makeResult(['ok'], 3))
    g4.deferred.reject(new Error('daemon offline'))
    const errOutcome = await awaitFinalSharedInlineChatOutcome(errToggle, () => true)
    expect(errOutcome?.status).toBe('failed')
    expect(harness.getEntry(key)?.status).toBe('error')
    expect(harness.getEntry(key)?.error).toBe('daemon offline')

    consumer.release()
  })

  it('resolves ChangesModeView renames, CombinedDiffViewer areas, conflict-review exclusion, and shared drafts for T4.1 reuse', () => {
    const wt = makeWorktree({ id: 'wt-1', path: '/repo/wt-1', repoId: 'repo-1' })
    const makeEligibilityState = (
      openFiles: OpenFile[],
      extra: Partial<InlineChatEligibilityStoreState> = {}
    ): InlineChatEligibilityStoreState => ({
      gitStatusHeadByWorktree: { 'wt-1': HEAD_SHA },
      gitBranchCompareSummaryByWorktree: {},
      openFiles,
      activeFileId: openFiles[0]?.id ?? null,
      repos: [],
      worktreesByRepo: { 'repo-1': [wt] },
      detectedWorktreesByRepo: {},
      projectGroups: [],
      folderWorkspaces: [],
      runtimeEnvironments: [],
      runtimeEnvironmentCatalogHydrated: true,
      removedRuntimeEnvironmentIds: new Set<string>(),
      getKnownWorktreeById: (id) => (id === 'wt-1' ? wt : undefined),
      inlineChatCapabilitiesByHost: {
        [LOCAL_EXECUTION_HOST_ID]: { supported: true }
      },
      inlineChatFileResolutions: {},
      ...extra
    })

    // 1) ChangesModeView (edit tab + side: 'original') on uncommitted rename resolves originalFilePath 'src/old.ts'.
    const editRenamed: OpenFile = {
      id: 'f-edit',
      filePath: '/repo/wt-1/src/new.ts',
      relativePath: 'src/new.ts',
      worktreeId: 'wt-1',
      language: 'typescript',
      isDirty: false,
      mode: 'edit'
    }
    const renameEntries = [
      {
        path: 'src/new.ts',
        oldPath: 'src/old.ts',
        status: 'renamed' as const,
        area: 'unstaged' as const
      }
    ]
    const changesOriginal = resolveMonacoInlineChatTarget(
      makeEligibilityState([editRenamed]),
      editRenamed,
      renameEntries,
      { relativePath: 'src/new.ts', worktreeId: 'wt-1', fileId: 'f-edit', side: 'original' }
    )
    expect(changesOriginal?.request.filePath).toBe('src/old.ts')
    expect(changesOriginal?.eligible.filePath).toBe('src/old.ts')
    expect(changesOriginal?.request.viewTarget).toEqual({ kind: 'commit', commitSha: HEAD_SHA })
    expect(changesOriginal?.defaultKey).toBe(
      buildInlineChatFileResolutionKey({
        hostId: LOCAL_EXECUTION_HOST_ID,
        worktree: 'id:wt-1',
        filePath: 'src/old.ts',
        viewTarget: { kind: 'commit', commitSha: HEAD_SHA }
      })
    )
    expect(changesOriginal?.eligible.resolutionKey).toBe(changesOriginal?.defaultKey)

    const changesModified = resolveMonacoInlineChatTarget(
      makeEligibilityState([editRenamed]),
      editRenamed,
      renameEntries,
      { relativePath: 'src/new.ts', worktreeId: 'wt-1', fileId: 'f-edit', side: 'modified' }
    )
    const expectedModifiedDefaultKey = buildInlineChatFileResolutionKey({
      hostId: LOCAL_EXECUTION_HOST_ID,
      worktree: 'id:wt-1',
      filePath: 'src/new.ts',
      viewTarget: { kind: 'working-tree', headSha: HEAD_SHA },
      workingTreeOldPath: 'src/old.ts'
    })
    expect(changesModified?.request.workingTreeOldPath).toBe('src/old.ts')
    expect(changesModified?.defaultKey).toBe(expectedModifiedDefaultKey)
    expect(changesModified?.eligible.resolutionKey).toBe(expectedModifiedDefaultKey)

    const modifiedIncludeOtherKey = changesModified?.includeOtherKey ?? ''
    const changesModifiedCachedFallback = resolveMonacoInlineChatTarget(
      makeEligibilityState([editRenamed], {
        inlineChatFileResolutions: {
          [modifiedIncludeOtherKey]: {
            key: modifiedIncludeOtherKey,
            request: {
              hostId: LOCAL_EXECUTION_HOST_ID,
              worktree: 'id:wt-1',
              filePath: 'src/new.ts',
              viewTarget: { kind: 'working-tree', headSha: HEAD_SHA },
              workingTreeOldPath: 'src/old.ts',
              includeNonAncestorUnanchored: true
            },
            status: 'ready',
            stale: false,
            result: makeResult(['a1']),
            error: null,
            generation: 1,
            updatedAt: 1
          }
        }
      }),
      editRenamed,
      renameEntries,
      { relativePath: 'src/new.ts', worktreeId: 'wt-1', fileId: 'f-edit', side: 'modified' }
    )
    expect(changesModifiedCachedFallback?.eligible.resolutionKey).toBe(modifiedIncludeOtherKey)

    // Explicit workingTreeOldPath is validated via validateDistinctOldPath after effectiveFilePath finalization.
    const resolveExplicit = (
      workingTreeOldPath: string,
      side: 'original' | 'modified' = 'modified'
    ) =>
      resolveMonacoInlineChatTarget(
        makeEligibilityState([editRenamed]),
        editRenamed,
        renameEntries,
        {
          relativePath: 'src/new.ts',
          worktreeId: 'wt-1',
          fileId: 'f-edit',
          side,
          workingTreeOldPath
        }
      )
    expect(resolveExplicit('src/new.ts')?.request.workingTreeOldPath).toBeUndefined()
    const sameAsOriginal = resolveExplicit('src/old.ts', 'original')
    expect(sameAsOriginal?.request.filePath).toBe('src/old.ts')
    expect(sameAsOriginal?.request.workingTreeOldPath).toBeUndefined()
    for (const invalidOldPath of ['../escape.ts', '/abs/old.ts', 'src\\old.ts', '']) {
      expect(resolveExplicit(invalidOldPath)?.request.workingTreeOldPath).toBeUndefined()
    }
    expect(resolveExplicit('src/custom-old.ts')?.request.workingTreeOldPath).toBe(
      'src/custom-old.ts'
    )

    // 2) CombinedDiffViewer forwards combinedSectionArea ('staged' -> index, 'unstaged' -> working-tree).
    const makeCombinedTab = (combinedAreaFilter: 'staged' | 'unstaged'): OpenFile => ({
      id: `f-combined-${combinedAreaFilter}`,
      filePath: '/repo/wt-1',
      relativePath: '',
      worktreeId: 'wt-1',
      language: 'plaintext',
      isDirty: false,
      mode: 'diff',
      diffSource: 'combined-uncommitted',
      combinedAreaFilter
    })
    const stagedTab = makeCombinedTab('staged')
    const unstagedTab = makeCombinedTab('unstaged')
    const stagedTarget = resolveMonacoInlineChatTarget(
      makeEligibilityState([stagedTab]),
      stagedTab,
      undefined,
      {
        relativePath: 'src/app.ts',
        worktreeId: 'wt-1',
        fileId: stagedTab.id,
        side: 'modified',
        combinedSectionArea: 'staged'
      }
    )
    const missingAreaTarget = resolveMonacoInlineChatTarget(
      makeEligibilityState([stagedTab]),
      stagedTab,
      undefined,
      { relativePath: 'src/app.ts', worktreeId: 'wt-1', fileId: stagedTab.id, side: 'modified' }
    )
    const unstagedTarget = resolveMonacoInlineChatTarget(
      makeEligibilityState([unstagedTab]),
      unstagedTab,
      undefined,
      {
        relativePath: 'src/app.ts',
        worktreeId: 'wt-1',
        fileId: unstagedTab.id,
        side: 'modified',
        combinedSectionArea: 'unstaged'
      }
    )
    expect(stagedTarget?.request.viewTarget).toEqual({ kind: 'index', headSha: HEAD_SHA })
    expect(missingAreaTarget).toBeNull()
    expect(unstagedTarget?.request.viewTarget).toEqual({ kind: 'working-tree', headSha: HEAD_SHA })

    // 3) Unqualified DiffViewer (no fileId) honors conflict-review exclusion and projects shared buffer drafts.
    const conflictTab: OpenFile = {
      id: 'f-conflict',
      filePath: '/repo/wt-1',
      relativePath: '',
      worktreeId: 'wt-1',
      language: 'plaintext',
      isDirty: false,
      mode: 'conflict-review',
      conflictReview: {
        source: 'live-summary',
        snapshotTimestamp: 1_760_000_000_000,
        entries: [{ path: 'src/app.ts', conflictKind: 'both_modified' }]
      }
    }
    expect(
      resolveMonacoInlineChatTarget(makeEligibilityState([conflictTab]), null, undefined, {
        relativePath: 'src/app.ts',
        worktreeId: 'wt-1',
        side: 'modified'
      })
    ).toBeNull()

    const primaryEdit: OpenFile = {
      id: 'f-primary',
      filePath: '/repo/wt-1/src/app.ts',
      relativePath: 'src/app.ts',
      worktreeId: 'wt-1',
      language: 'typescript',
      isDirty: true,
      mode: 'edit'
    }
    const draftTarget = resolveMonacoInlineChatTarget(
      makeEligibilityState([primaryEdit], {
        editorDrafts: { 'f-sibling': 'shared-draft-text' },
        editorBufferIdOf: { 'f-primary': 'buf-1', 'f-sibling': 'buf-1' },
        editorBufferViews: { 'buf-1': ['f-primary', 'f-sibling'] }
      }),
      primaryEdit,
      undefined,
      {
        relativePath: 'src/app.ts',
        worktreeId: 'wt-1',
        fileId: 'f-primary',
        baselineText: 'disk-text'
      }
    )
    expect(draftTarget?.eligible.liveText).toBe('shared-draft-text')
  })

  it('isolates active floating windows across worktrees and diff sides and matches controlled anchors', () => {
    const win: InlineChatFloatingThreadWindowState = {
      mode: 'thread',
      hostId: LOCAL_EXECUTION_HOST_ID,
      worktree: 'id:wt-1',
      worktreeId: 'wt-1',
      fileId: 'f-1',
      filePath: 'src/demo.ts',
      viewTarget: { kind: 'commit', commitSha: HEAD_SHA },
      resolutionKey: null,
      surfaceKind: 'monaco-diff-original',
      anchorId: 'a1',
      threadId: 't1',
      sessionId: 's1',
      anchorSnapshot: null,
      anchorRect: null
    }
    const hostId: ExecutionHostId = LOCAL_EXECUTION_HOST_ID
    const baseTarget = {
      eligible: {
        hostId,
        worktree: 'id:wt-1',
        surfaceKind: 'monaco-diff-original' as const
      },
      request: {
        filePath: 'src/demo.ts',
        viewTarget: { kind: 'commit' as const, commitSha: HEAD_SHA }
      }
    }
    expect(doesFloatingWindowMatchMonacoTarget(win, baseTarget)).toBe(true)
    // Different worktree on same host must not bleed active highlight.
    expect(
      doesFloatingWindowMatchMonacoTarget(win, {
        ...baseTarget,
        eligible: { ...baseTarget.eligible, worktree: 'id:wt-2' }
      })
    ).toBe(false)
    // Opposite diff side on identical commit anchor must not bleed active highlight.
    expect(
      doesFloatingWindowMatchMonacoTarget(win, {
        ...baseTarget,
        eligible: { ...baseTarget.eligible, surfaceKind: 'monaco-diff-modified' }
      })
    ).toBe(false)
    // Different viewTarget must not match.
    expect(
      doesFloatingWindowMatchMonacoTarget(win, {
        ...baseTarget,
        request: {
          filePath: 'src/demo.ts',
          viewTarget: { kind: 'working-tree', headSha: HEAD_SHA }
        }
      })
    ).toBe(false)

    const anchors = makeResult(['a1']).anchored
    // Controlled mode respects worktreeId, runtimeEnvironmentId, side, and fallback matching.
    expect(
      readControlledMonacoActiveAnchorId(
        win,
        {
          relativePath: 'src/demo.ts',
          worktreeId: 'wt-1',
          runtimeEnvironmentId: null,
          side: 'original'
        },
        anchors
      )
    ).toBe('a1')
    expect(
      readControlledMonacoActiveAnchorId(
        win,
        {
          relativePath: 'src/demo.ts',
          worktreeId: 'wt-1',
          runtimeEnvironmentId: null,
          side: 'modified'
        },
        anchors
      )
    ).toBeNull()
    expect(
      readControlledMonacoActiveAnchorId(
        win,
        { relativePath: 'src/demo.ts', worktreeId: 'wt-2', runtimeEnvironmentId: null },
        anchors
      )
    ).toBeNull()
    // PR Diff synthetic worktreeId delegates worktree matching to worktreeSelector.
    expect(
      readControlledMonacoActiveAnchorId(
        win,
        {
          relativePath: 'src/demo.ts',
          worktreeId: 'github-pr:acme/orca#42',
          worktreeSelector: 'id:wt-1',
          side: 'original'
        },
        anchors
      )
    ).toBe('a1')
    expect(readControlledMonacoActiveAnchorId(win, { relativePath: '' }, anchors)).toBe('a1')
  })

  it('recovers workingTreeOldPath and includeNonAncestorUnanchored from uncached resolutionKey and syncs floating snapshot', async () => {
    const hostId: ExecutionHostId = LOCAL_EXECUTION_HOST_ID
    const base = {
      hostId,
      worktree: 'id:wt-1',
      filePath: 'src/new.ts',
      viewTarget: { kind: 'working-tree' as const, headSha: HEAD_SHA }
    }
    const keyOf = (workingTreeOldPath?: string, includeNonAncestorUnanchored = false) =>
      buildInlineChatFileResolutionKey({
        ...base,
        ...(workingTreeOldPath ? { workingTreeOldPath } : {}),
        includeNonAncestorUnanchored
      })
    const keyWithOldFalse = keyOf('src/old.ts', false)
    const keyWithOldTrue = keyOf('src/old.ts', true)
    const keyEmptyFalse = keyOf(undefined, false)
    const keyEmptyTrue = keyOf(undefined, true)

    expect(parseInlineChatFileResolutionKeyOptions(base, keyWithOldFalse)).toEqual({
      workingTreeOldPath: 'src/old.ts',
      includeNonAncestorUnanchored: false
    })
    expect(parseInlineChatFileResolutionKeyOptions(base, keyWithOldTrue)).toEqual({
      workingTreeOldPath: 'src/old.ts',
      includeNonAncestorUnanchored: true
    })
    expect(parseInlineChatFileResolutionKeyOptions(base, keyEmptyFalse)).toEqual({
      includeNonAncestorUnanchored: false
    })
    expect(parseInlineChatFileResolutionKeyOptions(base, keyEmptyTrue)).toEqual({
      includeNonAncestorUnanchored: true
    })

    // Reject null/empty, same-as-filePath, invalid relative paths, malformed tails, and mismatched bases.
    const prefix = keyEmptyFalse.slice(0, -2)
    for (const badKey of [
      null,
      '',
      `${prefix}src/new.ts\0` + '0',
      `${prefix}../escape.ts\0` + '0',
      `${prefix}/abs.ts\0` + '0',
      `${prefix}src\\old.ts\0` + '0',
      `${prefix}src/old.ts\0` + '2',
      `${prefix}0`
    ]) {
      expect(parseInlineChatFileResolutionKeyOptions(base, badKey)).toBeNull()
    }
    expect(
      parseInlineChatFileResolutionKeyOptions(
        { ...base, filePath: 'src/other.ts' },
        keyWithOldFalse
      )
    ).toBeNull()

    // Uncached controlled badge click / post-eviction restore on renamed file preserves workingTreeOldPath & syncs snapshot.
    const harness = createRealResolutionHarness()
    const win: InlineChatFloatingThreadWindowState = {
      mode: 'thread',
      hostId: LOCAL_EXECUTION_HOST_ID,
      worktree: 'id:wt-1',
      worktreeId: 'wt-1',
      fileId: 'f-1',
      filePath: 'src/new.ts',
      viewTarget: { kind: 'working-tree', headSha: HEAD_SHA },
      resolutionKey: keyWithOldFalse,
      surfaceKind: 'monaco-diff-modified',
      anchorId: 'a1',
      threadId: 't1',
      sessionId: 's1',
      anchorSnapshot: null,
      anchorRect: null
    }
    harness.setFloatingWindow(win)
    expect(harness.getEntry(keyWithOldFalse)).toBeUndefined()

    const resolvedTarget = resolveFloatingWindowResolutionTarget(
      base,
      win.resolutionKey,
      harness.getEntry(win.resolutionKey ?? '')?.request
    )
    expect(resolvedTarget).toEqual({
      key: keyWithOldFalse,
      workingTreeOldPath: 'src/old.ts',
      includeNonAncestorUnanchored: false
    })

    const resolvePromise = harness.actions.resolveInlineChatFile({
      ...base,
      workingTreeOldPath: resolvedTarget.workingTreeOldPath,
      includeNonAncestorUnanchored: resolvedTarget.includeNonAncestorUnanchored
    })
    const rpc = pendingCalls.shift()
    expect(rpc?.filePath).toBe('src/new.ts')
    expect(rpc?.workingTreeOldPath).toBe('src/old.ts')
    expect(rpc?.includeNonAncestorUnanchored).toBeUndefined()

    const baseResult = makeResult(['a1'], 12)
    const syncedResult: ResolveInlineChatsForFileResult = {
      ...baseResult,
      anchored: baseResult.anchored.map((anchor) => ({
        ...anchor,
        anchorFilePath: 'src/new.ts',
        threads: [
          {
            threadId: 't1',
            anchorId: 'a1',
            sessionId: 's1',
            parentThreadId: null,
            forkSourceItemId: null,
            forkKind: 'root',
            originWorkspaceId: 'wt-1',
            originWorktreeIdentityKey: 'id:wt-1',
            isForeignWorktree: false,
            agentId: 'claude',
            supportsPermissionMode: true,
            liveState: 'idle',
            title: 'Renamed thread',
            messageCount: 1,
            createdAt: 1_760_000_000_000,
            updatedAt: 1_760_000_000_000
          }
        ]
      }))
    }
    rpc?.deferred.resolve(syncedResult)
    await resolvePromise

    expect(harness.getEntry(keyWithOldFalse)?.status).toBe('ready')
    const updatedWin = harness.getFloatingWindow()
    expect(updatedWin?.mode).toBe('thread')
    if (updatedWin?.mode === 'thread') {
      expect(updatedWin.anchorSnapshot?.anchorId).toBe('a1')
      expect(updatedWin.anchorSnapshot?.resolution).toEqual({
        kind: 'anchored',
        currentStartLine: 12,
        currentStartCol: 1,
        currentEndLine: 12,
        currentEndCol: 7
      })
    }

    // Uncached key with includeNonAncestorUnanchored=true recovers both options.
    expect(resolveFloatingWindowResolutionTarget(base, keyWithOldTrue, undefined)).toEqual({
      key: keyWithOldTrue,
      workingTreeOldPath: 'src/old.ts',
      includeNonAncestorUnanchored: true
    })
  })
})
