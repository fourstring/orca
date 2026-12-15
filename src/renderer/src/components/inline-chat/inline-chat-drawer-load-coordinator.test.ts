// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { composeWorktreeId } from '../../../../shared/worktree/id'
import { getLargeDiffRenderLimit } from '../../../../shared/source-control/diff/large-diff-render-limit'
import { useAppStore } from '@/store/index'
import { makeWorktree } from '@/store/slices/worktrees/worktree.test-fixture'
import { makeOpenFile } from '@/store/slices/editor/types/open-file.test-fixture'
import { useCombinedDiffSectionSelection } from '../editor/diff/sections/use-combined-diff-section-selection'
import { usePRDiffInlineChat } from '../editor/diff/sections/diff-section-item-props'
import {
  buildDiffViewerInlineChatSelectionMeta,
  useDiffInlineChatAnchors
} from '../editor/diff/monaco-view/diff-viewer-inline-chat-state'
import { useEditorPanelDiffContentLoader } from '../editor/loading/useEditorPanelDiffContentLoader'
import {
  captureCombinedSectionSource,
  stampCombinedDiffResult,
  type DiffContent
} from '../editor/loading/editor-panel-content-types'
import { FIXTURE_ANCHORED_COMMIT } from './inline-chat-drawer-data.test-fixture'
import { useInlineChatDrawerController } from './use-inline-chat-drawer-controller'
import { resolveEditorPanelInlineChatDrawerTarget } from './inline-chat-file-drawer-targets'
import { buildInlineChatRevealAnchorRequest } from './inline-chat-reveal-contract'
import { revealInlineChatAnchorViaRegisteredSurface } from './inline-chat-surface-registry'
import { resolveMonacoInlineChatTarget } from './inline-chat-drawer-rename-paths'
import type {
  ResolvedInlineAnchor,
  ResolveInlineChatsForFileResult
} from '../../../../shared/inline-chat/inline-chat-types'
import type {
  InlineChatFileResolutionEntry,
  InlineChatFileResolutionRequest,
  ResolveInlineChatFileInput,
  ResolveInlineChatFileOptions
} from '@/store/slices/inline-chat/inline-chat-store-types'
import {
  acquireSharedInlineChatResolution,
  awaitFinalSharedInlineChatOutcome,
  claimSharedInlineChatConsumer,
  clearInlineChatLoadCoordinatorForTests,
  encodeInlineChatBaselineDescriptor,
  hasSharedInlineChatInFlight,
  inspectResolvedInlineChatBaseline,
  readReadyInlineChatEntryGeneration,
  recordFailedInlineChatBaseline,
  recordResolvedInlineChatBaseline,
  shouldAcquireDrawerResolutionEntry
} from './inline-chat-drawer-load-coordinator'

const REQUEST: InlineChatFileResolutionRequest = {
  hostId: 'local',
  worktree: 'wt-1',
  filePath: 'src/app.ts',
  viewTarget: { kind: 'working-tree', headSha: 'a'.repeat(40) },
  includeNonAncestorUnanchored: false
}

const EMPTY_RESULT: ResolveInlineChatsForFileResult = {
  repoIdentity: { kind: 'git', repoCommonDirKey: 'repo:1', remoteKeys: [] },
  anchored: [],
  unanchored: [],
  hasHiddenNonAncestorUnanchored: false,
  renameLimitExceeded: false,
  renameLookupTimedOut: false
}

function makeLineResult(anchorId: string, line: number): ResolveInlineChatsForFileResult {
  const anchor: ResolvedInlineAnchor = {
    ...FIXTURE_ANCHORED_COMMIT,
    anchorId,
    anchorFilePath: 'src/app.ts',
    originalRange: { startLine: line, startCol: 1, endLine: line, endCol: 8 },
    selectedRawText: `line-${line}`,
    resolution: {
      kind: 'anchored',
      currentStartLine: line,
      currentStartCol: 1,
      currentEndLine: line,
      currentEndCol: 8
    },
    threads: []
  }
  return { ...EMPTY_RESULT, anchored: [anchor] }
}

type Deferred<T> = PromiseWithResolvers<T>
const createDeferred = <T>() => Promise.withResolvers<T>()

describe('Diff surface ownership and shared drawer resolution', () => {
  const initial = useAppStore.getState()
  const headSha = 'a'.repeat(40)
  const baseSha = 'b'.repeat(40)
  const repoId = 'repo-1'
  const repoPath = '/code/app'
  const worktreeId = composeWorktreeId(repoId, repoPath)
  const file = makeOpenFile({
    id: 'diff-1',
    filePath: '/code/app/src/app.ts',
    relativePath: 'src/app.ts',
    worktreeId,
    mode: 'diff',
    diffSource: 'unstaged'
  })
  const text = {
    headSha,
    indexOid: baseSha,
    kind: 'text' as const,
    originalContent: 'before',
    modifiedContent: 'after',
    originalIsBinary: false as const,
    modifiedIsBinary: false as const
  }
  const limit = getLargeDiffRenderLimit({ ...text, originalContent: '\n'.repeat(121000) })
  const loads: ResolveInlineChatFileInput[] = []
  const status = {
    path: file.relativePath,
    status: 'renamed',
    area: 'staged',
    indexOid: baseSha
  } as const

  beforeEach(() => {
    clearInlineChatLoadCoordinatorForTests()
    loads.length = 0
    const pending = createDeferred<ResolveInlineChatsForFileResult>()
    useAppStore.setState({
      resolveInlineChatFile: (input) => {
        loads.push(input)
        return pending.promise
      },
      repos: [{ id: repoId, path: repoPath, displayName: 'app', badgeColor: '#000', addedAt: 1 }],
      worktreesByRepo: {
        [repoId]: [makeWorktree({ id: worktreeId, path: repoPath, repoId, head: headSha })]
      },
      openFiles: [file],
      gitStatusByWorktree: { [worktreeId]: [{ ...status, status: 'modified', area: 'unstaged' }] },
      inlineChatCapabilitiesByHost: { local: { supported: true } },
      ensureInlineChatRepoSubscribed: () => () => {}
    })
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    useAppStore.setState(initial, true)
  })

  it('leases each side once, detaches the unified original, and unfolds before centering on the registered side', async () => {
    const events: string[] = []
    const pane = (name: string) => {
      const subscribe = () => ({ dispose: () => {} })
      const node = document.createElement('div')
      document.body.append(node)
      const model = { getLineCount: () => 20, getLineMaxColumn: () => 12 }
      return {
        getContainerDomNode: () => node,
        getDomNode: () => node,
        getModel: () => model,
        getOption: () => 19,
        getScrollTop: () => 0,
        getTopForLineNumber: () => 0,
        getVisibleRanges: () => (events.includes('expand') ? [visible] : []),
        getLayoutInfo: () => ({ glyphMarginLeft: 0, glyphMarginWidth: 38, height: 200 }),
        updateOptions: () => {},
        onDidDispose: subscribe,
        onDidLayoutChange: subscribe,
        onDidScrollChange: subscribe,
        onDidChangeConfiguration: subscribe,
        onDidChangeModel: subscribe,
        onDidChangeModelContent: subscribe,
        createDecorationsCollection: () => {
          events.push(`${name}:attach`)
          return { clear: () => {}, set: () => [] }
        },
        setSelection: () => events.push(`${name}:select`),
        revealLineInCenter: (line: number) => events.push(`${name}:${line}`),
        focus: () => events.push(`${name}:focus`)
      }
    }
    const visible = { startLineNumber: 8, endLineNumber: 8, startColumn: 1, endColumn: 12 }
    const original = pane('original')
    const modified = pane('modified')
    const diff = {
      getOriginalEditor: () => original,
      getModifiedEditor: () => modified,
      showAllUnchangedRegions: () => events.push('expand')
    }
    const mount = renderHook(
      ({ sideBySide, limited }) => {
        const meta = buildDiffViewerInlineChatSelectionMeta({
          modelOwnerKey: file.id,
          worktreeId,
          viewStateId: 'view',
          relativePath: file.relativePath,
          effectiveSideBySide: sideBySide,
          baseDisabled: limited,
          originalDisabled: false,
          modifiedDisabled: false,
          baselineText: text.modifiedContent
        })
        useDiffInlineChatAnchors(diff, meta, text.originalContent, text.modifiedContent)
        const drawer = resolveEditorPanelInlineChatDrawerTarget({
          state: useAppStore.getState(),
          activeFile: file,
          isSingleDiff: true,
          isChangesMode: false,
          isMarkdown: false,
          isDiffSurface: true,
          sideBySide,
          gitStatusEntries: undefined,
          diffContent: limited ? { ...text, largeDiffRenderLimit: limit } : text
        })!
        return { meta, drawer: useInlineChatDrawerController({ ...drawer, viewStateId: 'view' }) }
      },
      { initialProps: { sideBySide: false, limited: false } }
    )
    await act(async () => {})
    expect(loads.map((load) => load.viewTarget)).toEqual(
      expect.arrayContaining([
        { kind: 'index', headSha },
        { kind: 'working-tree', headSha }
      ])
    )
    expect(loads).toHaveLength(2)
    expect(events).toEqual(['modified:attach'])
    const request = buildInlineChatRevealAnchorRequest({
      anchor: makeLineResult('original', 8).anchored[0],
      fileId: file.id,
      viewStateId: 'view',
      filePath: file.filePath,
      relativePath: file.relativePath,
      side: 'original',
      surfaceKind: 'monaco-diff-original',
      viewTarget: { kind: 'index', headSha }
    })
    expect(
      await revealInlineChatAnchorViaRegisteredSurface({ ...request, isUnifiedOriginalOnly: true })
    ).toEqual({ handled: false, reason: 'requires-side-by-side' })
    mount.rerender({ sideBySide: true, limited: false })
    expect(await revealInlineChatAnchorViaRegisteredSurface(request)).toEqual({ handled: true })
    expect(events.join(' ')).toBe(
      'modified:attach original:attach original:select expand original:8 original:focus'
    )
    expect(loads).toHaveLength(2)
    mount.rerender({ sideBySide: true, limited: true })
    expect(mount.result.current.meta.originalInlineChat.disabled).toBe(true)
    expect(mount.result.current.meta.modifiedInlineChat.disabled).toBe(true)
    expect(mount.result.current.drawer).toMatchObject({
      supported: true,
      isLargeDiffLimited: true,
      canReanchor: false
    })
    expect(await revealInlineChatAnchorViaRegisteredSurface(request)).toEqual({
      handled: false,
      reason: 'unavailable'
    })
  })

  it('does not resolve virtual overscan or collapsed rows and keeps both mixed areas distinct', async () => {
    useAppStore.setState({
      gitStatusByWorktree: { [worktreeId]: [status] },
      openFiles: [{ ...file, relativePath: '', filePath: repoPath, diffSource: 'combined-all' }]
    })
    const row = {
      key: 'staged:src/app.ts',
      ...status,
      oldPath: 'src/old.ts',
      ...text,
      dirty: false,
      loading: false,
      diffResult: text,
      largeDiffRenderLimit: null
    }
    const stamped = (staged: boolean) => {
      const state = useAppStore.getState()
      const area = staged ? ('staged' as const) : ('unstaged' as const)
      const entry = { ...row, collapsed: false, area }
      const source = captureCombinedSectionSource(state, state.openFiles[0], entry)
      return { ...entry, diffResult: stampCombinedDiffResult(text, source, source) }
    }
    const scope = { fileId: file.id, viewStateId: 'pane' }
    const hook = renderHook(
      ({ visible, collapsed, staged }) =>
        useCombinedDiffSectionSelection(
          { current: null },
          null,
          { ...stamped(staged), collapsed },
          'typescript',
          worktreeId,
          { ...scope, visible, sideBySide: true, isLargeDiffLimited: false }
        ),
      { initialProps: { visible: false, collapsed: false, staged: true } }
    )
    expect(hook.result.current).toBeNull()
    hook.rerender({ visible: true, collapsed: true, staged: true })
    expect(hook.result.current).toBeNull()
    expect(loads).toEqual([])
    hook.rerender({ visible: true, collapsed: false, staged: true })
    expect(hook.result.current).toMatchObject({
      sectionKey: row.key,
      viewStateId: 'pane',
      originalFilePath: 'src/old.ts',
      workingTreeOldPath: 'src/old.ts',
      originalViewTarget: { kind: 'commit', commitSha: headSha },
      primaryViewTarget: { kind: 'index', headSha }
    })
    renderHook(() => useInlineChatDrawerController(hook.result.current!))
    await act(async () => {})
    expect(loads).toHaveLength(2)
    hook.rerender({ visible: true, collapsed: false, staged: false })
    expect(hook.result.current).toMatchObject({
      originalViewTarget: { kind: 'index', headSha },
      primaryViewTarget: { kind: 'working-tree', headSha }
    })
  })

  it('reads the pre-rename HEAD without replacing working-tree text and shares the drawer target', async () => {
    const edit = { ...file, mode: 'edit' as const, diffSource: undefined }
    const rename = {
      area: 'staged' as const,
      status: 'renamed' as const,
      path: file.relativePath,
      oldPath: 'src/old.ts'
    }
    useAppStore.setState({ openFiles: [edit], gitStatusByWorktree: { [worktreeId]: [rename] } })
    const diff = async (input: { oldPath?: string; staged: boolean }) =>
      input.oldPath === rename.oldPath && !input.staged ? text : { ...text, originalContent: '' }
    vi.stubGlobal('api', { git: { diff } })
    let contents: Record<string, DiffContent> = {}
    const hook = renderHook(() =>
      useEditorPanelDiffContentLoader({
        diffReadGenerationCounterRef: { current: 0 },
        diffReadGenerationRef: { current: {} },
        outstandingDiffReadsRef: { current: {} },
        setDiffContents: (next) => {
          contents = typeof next === 'function' ? next(contents) : next
        }
      })
    )
    await hook.result.current(edit)
    expect(contents[edit.id]).toMatchObject({
      originalContent: 'before',
      modifiedContent: 'after',
      loadedOldPath: rename.oldPath
    })
    const state = useAppStore.getState()
    const target = resolveMonacoInlineChatTarget(state, edit, [rename], {
      relativePath: file.relativePath,
      worktreeId,
      side: 'original',
      fileId: file.id
    })
    const drawer = resolveEditorPanelInlineChatDrawerTarget({
      state,
      activeFile: edit,
      gitStatusEntries: [rename],
      isChangesMode: true,
      isSingleDiff: false,
      isDiffSurface: true,
      isMarkdown: false,
      sideBySide: true,
      diffContent: contents[edit.id],
      fileContent: { content: 'after', isBinary: false }
    })
    expect(target?.request).toMatchObject({
      filePath: rename.oldPath,
      viewTarget: { kind: 'commit', commitSha: headSha }
    })
    expect(drawer?.originalFilePath).toBe(target?.request.filePath)
    expect(drawer?.originalViewTarget).toEqual(target?.request.viewTarget)
    expect(drawer?.originalTargetStale).toBe(false)
  })

  it('requires both a matching checkout and a verified PR revision before granting a commit target', async () => {
    vi.stubGlobal('api', {
      git: {
        commitCompare: async ({ commitId }: { commitId: string }) => ({
          summary: {
            status: commitId === 'c'.repeat(40) ? 'invalid-commit' : 'ready',
            commitOid: commitId
          }
        })
      }
    })
    const hook = renderHook((source) => usePRDiffInlineChat(source, () => {}), {
      initialProps: { repoPath, repoId, headSha, baseSha }
    })
    await act(async () => {})
    expect(hook.result.current).toMatchObject({
      headSha,
      baseSha,
      worktreeSelector: `id:${worktreeId}`
    })
    hook.rerender({ repoPath, repoId, headSha: 'c'.repeat(40), baseSha })
    expect(hook.result.current).toBeNull()
    await act(async () => {})
    expect(hook.result.current).toBeNull()
    hook.rerender({ repoPath: '/wrong', repoId, headSha, baseSha })
    await act(async () => {})
    expect(hook.result.current).toBeNull()
  })
})

describe('inline-chat-drawer-load-coordinator concurrency invariants', () => {
  beforeEach(() => {
    clearInlineChatLoadCoordinatorForTests()
  })

  it('shares in-flight loads across splits and aborts only when the final consumer releases', async () => {
    const signals: AbortSignal[] = []
    let resolveLoad!: (value: ResolveInlineChatsForFileResult | null) => void
    const resolveFn = (
      _params: ResolveInlineChatFileInput,
      options?: ResolveInlineChatFileOptions
    ): Promise<ResolveInlineChatsForFileResult | null> => {
      if (options?.signal) {
        signals.push(options.signal)
      }
      return new Promise((resolve) => {
        resolveLoad = resolve
      })
    }

    const leaseA = acquireSharedInlineChatResolution({ key: 'k1', request: REQUEST, resolveFn })
    const leaseB = acquireSharedInlineChatResolution({ key: 'k1', request: REQUEST, resolveFn })

    expect(leaseA.promise).toBe(leaseB.promise)
    expect(hasSharedInlineChatInFlight(resolveFn, 'k1')).toBe(true)

    leaseA.release()
    expect(signals[0].aborted).toBe(false)
    expect(hasSharedInlineChatInFlight(resolveFn, 'k1')).toBe(true)

    resolveLoad(EMPTY_RESULT)
    await expect(leaseB.promise).resolves.toBe(EMPTY_RESULT)
    expect(hasSharedInlineChatInFlight(resolveFn, 'k1')).toBe(false)

    // Releasing final consumer while in-flight aborts the active signal.
    const leaseC = acquireSharedInlineChatResolution({ key: 'k2', request: REQUEST, resolveFn })
    const signalC = signals.at(-1)!
    expect(signalC.aborted).toBe(false)
    leaseC.release()
    expect(signalC.aborted).toBe(true)
    expect(hasSharedInlineChatInFlight(resolveFn, 'k2')).toBe(false)
  })

  it('supersedes prior in-flight generation on force refresh without stranding surviving consumers', () => {
    const signals: AbortSignal[] = []
    const resolveFn = (
      _params: ResolveInlineChatFileInput,
      options?: ResolveInlineChatFileOptions
    ): Promise<ResolveInlineChatsForFileResult | null> => {
      if (options?.signal) {
        signals.push(options.signal)
      }
      return new Promise(() => {})
    }

    const leaseA = acquireSharedInlineChatResolution({
      key: 'k-force',
      request: REQUEST,
      resolveFn
    })
    const firstSignal = signals.at(-1)!
    const leaseB = acquireSharedInlineChatResolution({
      key: 'k-force',
      request: REQUEST,
      resolveFn,
      force: true
    })
    const secondSignal = signals.at(-1)!

    expect(firstSignal.aborted).toBe(true)
    expect(secondSignal.aborted).toBe(false)
    leaseA.release()
    expect(secondSignal.aborted).toBe(false)
    leaseB.release()
    expect(secondSignal.aborted).toBe(true)

    // Same forceKey joins idempotently; a newer forceKey supersedes and aborts the prior signal.
    const consumer = claimSharedInlineChatConsumer({ key: 'k-idem', resolveFn })
    const p1 = consumer.ensureInFlight({ request: REQUEST, force: true, forceKey: 'refresh:1' })
    const sig1 = signals.at(-1)!
    const p2 = consumer.ensureInFlight({ request: REQUEST, force: true, forceKey: 'refresh:1' })
    expect(p1).toBe(p2)
    expect(sig1.aborted).toBe(false)

    const p3 = consumer.ensureInFlight({ request: REQUEST, force: true, forceKey: 'refresh:2' })
    const sig2 = signals.at(-1)!
    expect(p3).not.toBe(p1)
    expect(sig1.aborted).toBe(true)
    expect(sig2.aborted).toBe(false)
    consumer.release()
    expect(sig2.aborted).toBe(true)
  })

  it('prevents permanent error auto-retry while joining coordinator-owned loads and reacquiring missing entries', () => {
    const resolveFn = (): Promise<ResolveInlineChatsForFileResult | null> => new Promise(() => {})
    const errorEntry: InlineChatFileResolutionEntry = {
      key: 'k-state',
      request: REQUEST,
      status: 'error',
      result: null,
      error: 'daemon offline',
      stale: true,
      generation: 1,
      updatedAt: 1
    }

    expect(
      shouldAcquireDrawerResolutionEntry({
        entry: undefined,
        force: false,
        resolveFn,
        key: 'k-state'
      })
    ).toBe(true)
    expect(
      shouldAcquireDrawerResolutionEntry({
        entry: errorEntry,
        force: false,
        resolveFn,
        key: 'k-state'
      })
    ).toBe(false)
    expect(
      shouldAcquireDrawerResolutionEntry({
        entry: errorEntry,
        force: true,
        resolveFn,
        key: 'k-state'
      })
    ).toBe(true)
    expect(
      shouldAcquireDrawerResolutionEntry({
        entry: { ...errorEntry, status: 'loading', error: null, stale: false },
        force: false,
        resolveFn,
        key: 'k-state'
      })
    ).toBe(false)

    const lease = acquireSharedInlineChatResolution({ key: 'k-state', request: REQUEST, resolveFn })
    expect(
      shouldAcquireDrawerResolutionEntry({
        entry: { ...errorEntry, status: 'loading', error: null, stale: false },
        force: false,
        resolveFn,
        key: 'k-state'
      })
    ).toBe(true)
    lease.release()
  })

  it('enforces unknown-to-known, save-first, reload-first, and failure baseline verification boundaries', async () => {
    const key = 'k-base'
    // Already-ready stored result without a recorded baseline must reconcile once when sig1 arrives.
    expect(inspectResolvedInlineChatBaseline(key, 'sig1', undefined, undefined, true)).toEqual({
      effective: 'sig1',
      mismatch: true,
      failed: false,
      needsReconcile: true
    })

    // Cold unknown-start (null) in-flight load must be superseded, never relabeled, when sig1 arrives.
    const runs: {
      deferred: Deferred<ResolveInlineChatsForFileResult | null>
      signal?: AbortSignal
    }[] = []
    const resolveFn = (
      _params: ResolveInlineChatFileInput,
      options?: ResolveInlineChatFileOptions
    ): Promise<ResolveInlineChatsForFileResult | null> => {
      const deferred = createDeferred<ResolveInlineChatsForFileResult | null>()
      runs.push({ deferred, signal: options?.signal })
      return deferred.promise
    }
    const consumer = claimSharedInlineChatConsumer({ key, resolveFn })
    const unknownRun = consumer.ensureInFlightOutcome({
      request: REQUEST,
      origin: 'initial',
      baselineDescriptor: null
    })
    expect(inspectResolvedInlineChatBaseline(key, 'sig1', resolveFn, undefined, false)).toEqual({
      effective: 'sig1',
      mismatch: true,
      failed: false,
      needsReconcile: true
    })
    const verifiedRun = consumer.ensureInFlightOutcome({
      request: REQUEST,
      force: true,
      forceKey: 'baseline:sig1',
      origin: 'baseline',
      baselineDescriptor: 'sig1'
    })
    expect(verifiedRun).not.toBe(unknownRun)
    expect(runs[0].signal?.aborted).toBe(true)
    expect(runs[1].signal?.aborted).toBe(false)

    // Late unknown-start L2 must not stamp sig1; verified L3 settles and records sig1.
    runs[0].deferred.resolve(makeLineResult('anc', 2))
    expect((await unknownRun).status).toBe('superseded')
    expect(
      inspectResolvedInlineChatBaseline(key, 'sig1', resolveFn, undefined, false)
    ).toMatchObject({
      effective: 'sig1',
      mismatch: true,
      needsReconcile: false
    })
    runs[1].deferred.resolve(makeLineResult('anc', 3))
    expect((await verifiedRun).result?.anchored[0].resolution).toMatchObject({
      kind: 'anchored',
      currentStartLine: 3
    })
    expect(inspectResolvedInlineChatBaseline(key, 'sig1', resolveFn, undefined, true)).toEqual({
      effective: 'sig1',
      mismatch: false,
      failed: false,
      needsReconcile: false
    })
    consumer.release()

    // Save-first, failure boundary, and reload-first transitions.
    const savePending = encodeInlineChatBaselineDescriptor('sig2', 'sig1')
    expect(inspectResolvedInlineChatBaseline(key, savePending)).toEqual({
      effective: 'sig2',
      mismatch: true,
      failed: false,
      needsReconcile: true
    })
    recordFailedInlineChatBaseline(key, savePending)
    expect(inspectResolvedInlineChatBaseline(key, savePending)).toEqual({
      effective: 'sig2',
      mismatch: true,
      failed: true,
      needsReconcile: false
    })
    recordResolvedInlineChatBaseline(key, savePending)
    expect(
      inspectResolvedInlineChatBaseline(key, encodeInlineChatBaselineDescriptor('sig2', 'sig2'))
    ).toEqual({ effective: 'sig2', mismatch: false, failed: false, needsReconcile: false })

    const reloadPending = encodeInlineChatBaselineDescriptor('sig2', 'sig3')
    expect(inspectResolvedInlineChatBaseline(key, reloadPending)).toEqual({
      effective: 'sig3',
      mismatch: true,
      failed: false,
      needsReconcile: true
    })
    recordResolvedInlineChatBaseline(key, reloadPending)
    expect(
      inspectResolvedInlineChatBaseline(key, encodeInlineChatBaselineDescriptor('sig3', 'sig3'))
    ).toEqual({ effective: 'sig3', mismatch: false, failed: false, needsReconcile: false })
  })

  it('supersedes cold first-load baselines (L2->L3) across split panes and chains awaited outcomes', async () => {
    const runs: {
      deferred: Deferred<ResolveInlineChatsForFileResult | null>
      signal?: AbortSignal
    }[] = []
    const resolveFn = (
      _params: ResolveInlineChatFileInput,
      options?: ResolveInlineChatFileOptions
    ): Promise<ResolveInlineChatsForFileResult | null> => {
      const deferred = createDeferred<ResolveInlineChatsForFileResult | null>()
      runs.push({ deferred, signal: options?.signal })
      return deferred.promise
    }

    const keyB = 'cold:B'
    const baselineNotifications: number[] = []
    const pane1 = claimSharedInlineChatConsumer({
      key: keyB,
      resolveFn,
      onBaselineChange: () => baselineNotifications.push(1)
    })
    const pane2 = claimSharedInlineChatConsumer({
      key: keyB,
      resolveFn,
      onBaselineChange: () => baselineNotifications.push(2)
    })

    const initialP1 = pane1.ensureInFlightOutcome({
      request: REQUEST,
      origin: 'initial',
      baselineDescriptor: encodeInlineChatBaselineDescriptor('sig1', 'sig1')
    })
    const initialP2 = pane2.ensureInFlightOutcome({
      request: REQUEST,
      origin: 'initial',
      baselineDescriptor: encodeInlineChatBaselineDescriptor('sig1', 'sig1')
    })
    expect(initialP1).toBe(initialP2)

    const reloadFirstB2 = encodeInlineChatBaselineDescriptor('sig1', 'sig2')
    const awaitedFinal = awaitFinalSharedInlineChatOutcome(initialP1, () => true)
    const supersededP = pane1.ensureInFlightOutcome({
      request: REQUEST,
      force: true,
      forceKey: 'baseline:sig2',
      origin: 'baseline',
      baselineDescriptor: reloadFirstB2
    })
    expect(runs[0].signal?.aborted).toBe(true)
    expect(runs[1].signal?.aborted).toBe(false)

    // Same-baseline split pane 2 joins the superseding L3 promise directly.
    const joinedP2 = pane2.ensureInFlightOutcome({
      request: REQUEST,
      force: true,
      forceKey: 'baseline:sig2',
      origin: 'baseline',
      baselineDescriptor: encodeInlineChatBaselineDescriptor('sig2', 'sig2')
    })
    expect(joinedP2).toBe(supersededP)

    // Initiator pane 1 unmounting keeps L3 alive for pane 2; late L2 never stamps sig2.
    pane1.release()
    expect(runs[1].signal?.aborted).toBe(false)
    runs[0].deferred.resolve(makeLineResult('b-anchor', 2))
    expect((await initialP1).status).toBe('superseded')
    expect(inspectResolvedInlineChatBaseline(keyB, reloadFirstB2, resolveFn)).toMatchObject({
      effective: 'sig2',
      mismatch: true
    })

    runs[1].deferred.resolve(makeLineResult('b-anchor', 3))
    const finalOutcome = await awaitedFinal
    expect(finalOutcome?.status).toBe('succeeded')
    expect(finalOutcome?.result?.anchored[0].resolution).toMatchObject({
      kind: 'anchored',
      currentStartLine: 3
    })
    expect(baselineNotifications).toContain(2)

    pane2.release()
  })

  it('keeps failed baseline latch loop-free at failedGeneration and unwedges when a newer store generation resolves ready', async () => {
    const key = 'local:wt-1:src/recover.ts:working-tree'
    recordResolvedInlineChatBaseline(key, 'sig-v1')
    let storeEntry: InlineChatFileResolutionEntry = {
      key,
      request: REQUEST,
      status: 'ready',
      stale: false,
      result: makeLineResult('a1', 10),
      error: null,
      generation: 1,
      updatedAt: 1
    }
    let nextCallFails = true
    const resolveFn = async () => {
      const nextGen = storeEntry.generation + 1
      if (nextCallFails) {
        storeEntry = {
          ...storeEntry,
          status: 'error',
          stale: true,
          error: 'offline',
          generation: nextGen
        }
        throw new Error('offline')
      }
      const fresh = makeLineResult('a1', 15)
      storeEntry = {
        ...storeEntry,
        status: 'ready',
        stale: false,
        error: null,
        result: fresh,
        generation: nextGen
      }
      return fresh
    }

    const consumer = claimSharedInlineChatConsumer({ key, resolveFn })
    const failedOutcome = await consumer.ensureInFlightOutcome({
      request: REQUEST,
      force: true,
      forceKey: 'baseline:sig-v2',
      origin: 'baseline',
      baselineDescriptor: 'sig-v2',
      getStoreEntry: () => storeEntry
    })
    expect(failedOutcome.status).toBe('failed')
    expect(storeEntry.generation).toBe(2)

    // While entry stays failed at gen 2 (or a newer gen 3 is still loading/error), latch stays active with no retry loop.
    expect(
      inspectResolvedInlineChatBaseline(
        key,
        'sig-v2',
        resolveFn,
        undefined,
        true,
        readReadyInlineChatEntryGeneration(storeEntry)
      )
    ).toEqual({ effective: 'sig-v2', mismatch: true, failed: true, needsReconcile: false })
    expect(
      inspectResolvedInlineChatBaseline(
        key,
        'sig-v2',
        resolveFn,
        undefined,
        true,
        readReadyInlineChatEntryGeneration({ ...storeEntry, status: 'loading', generation: 3 })
      )
    ).toEqual({ effective: 'sig-v2', mismatch: true, failed: true, needsReconcile: false })

    // Once a store-owned refresh succeeds at generation 3 (ready & !stale), latch unwedges to needsReconcile: true.
    storeEntry = {
      ...storeEntry,
      status: 'ready',
      stale: false,
      error: null,
      result: makeLineResult('a1', 15),
      generation: 3
    }
    expect(
      inspectResolvedInlineChatBaseline(
        key,
        'sig-v2',
        resolveFn,
        undefined,
        true,
        readReadyInlineChatEntryGeneration(storeEntry)
      )
    ).toEqual({ effective: 'sig-v2', mismatch: true, failed: false, needsReconcile: true })

    // Coordinator reconciles once, clears the failure latch, and records sig-v2 cleanly.
    nextCallFails = false
    const recoveredOutcome = await consumer.ensureInFlightOutcome({
      request: REQUEST,
      force: true,
      forceKey: 'baseline:sig-v2',
      origin: 'baseline',
      baselineDescriptor: 'sig-v2',
      getStoreEntry: () => storeEntry
    })
    expect(recoveredOutcome.status).toBe('succeeded')
    expect(
      inspectResolvedInlineChatBaseline(
        key,
        'sig-v2',
        resolveFn,
        undefined,
        true,
        readReadyInlineChatEntryGeneration(storeEntry)
      )
    ).toEqual({ effective: 'sig-v2', mismatch: false, failed: false, needsReconcile: false })

    consumer.release()
  })
})
