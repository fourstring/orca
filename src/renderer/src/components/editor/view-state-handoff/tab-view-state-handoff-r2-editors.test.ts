// @vitest-environment happy-dom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'
import {
  workspaceIdentityOf,
  type WorkspaceIdentity
} from '../../../../../shared/window-ownership/window-claim-types'
import type { Tab } from '../../../../../shared/workspace-layout/tab-groups/tab-types'
import { useAppStore } from '@/store/index'
import type { DiffSection } from '../diff/sections/diff-section-types'
import type { VirtualizedScrollAnchor } from '@/lib/list-interaction/virtualized-scrolling/useVirtualizedScrollAnchor'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { combinedDiffViewPreferences } from '../combined-diff/remember-view/combined-diff-view-memory'
import {
  claimCombinedDiffView,
  clearCombinedDiffViewMemory,
  readCombinedDiffViewMemory,
  releaseCombinedDiffView,
  rememberCombinedDiffView
} from '../combined-diff/remember-view/combined-diff-view-cache'
import { mountCombinedDiffV3Session } from './combined-diff-handoff-v3.test-fixture'
import { readCombinedDiffViewSeed } from '../combined-diff/remember-view/combined-diff-view-seed'
import { scrollTopCache } from '../model-lifetime/retention/editor-view-state-cache'
import {
  installMonacoViewStateTracking,
  resolveMountedEditorAutoFocus
} from '../monaco/monaco-view-state-persistence'
import {
  buildCombinedDiffLiveAnchor,
  useCombinedDiffViewStateHandoff
} from './combined-diff-view-handoff'
import { clearLiveEditorViewRegistry } from './live-editor-view-registry'
import {
  resolveMarkdownHandoffScrollTop,
  runBoundedMarkdownScrollRestore
} from './markdown-anchor-dom'
import { useMarkdownPreviewViewStateHandoff } from './markdown-view-state-handoff'
import type { VirtualMarkdownPreviewNavigation } from '../markdown-preview/viewport/use-markdown-preview-navigation'
import { resetTabViewModeOverrides } from './tab-view-mode-overrides'
import { captureTabViewStateSnapshots } from './tab-view-state-capture'
import { buildTabViewContentKey, computeMarkdownContentVersion } from './tab-view-state-content-key'
import {
  hasPendingOrAppliedViewStateHandoff,
  noteFramedEditorTabsAdded,
  peekTabViewStateHandoff,
  receiveTabViewStateHandoff,
  resetTabViewStateHandoffStore
} from './tab-view-state-handoff-store'

const WS_KEY = 'repo::/ws'
const WS: WorkspaceIdentity = workspaceIdentityOf(LOCAL_EXECUTION_HOST_ID, WS_KEY)

function makeEditFile(id: string, filePath: string): OpenFile {
  return {
    id,
    filePath,
    relativePath: filePath.split('/').at(-1) ?? filePath,
    worktreeId: WS_KEY,
    language: filePath.endsWith('.md') ? 'markdown' : 'typescript',
    mode: 'edit',
    isDirty: false
  }
}

function makeDiffFile(id: string, filePath: string): OpenFile {
  return {
    id,
    filePath,
    relativePath: filePath.split('/').at(-1) ?? filePath,
    worktreeId: WS_KEY,
    language: 'typescript',
    mode: 'diff',
    diffSource: 'unstaged',
    isDirty: false
  }
}

function makeTab(
  id: string,
  entityId: string,
  groupId = 'g1',
  contentType: Tab['contentType'] = 'editor'
): Tab {
  return {
    id,
    entityId,
    groupId,
    worktreeId: WS_KEY,
    executionHostId: LOCAL_EXECUTION_HOST_ID,
    contentType,
    label: id,
    customLabel: null,
    color: null,
    isPreview: false,
    isPinned: false,
    sortOrder: 0,
    createdAt: 1
  }
}

function makeFakeMonaco(uri: string, lineCount = 600) {
  const container = document.createElement('div')
  let scrollTop = 0
  const restoredStates: unknown[] = []
  let disposeCb: (() => void) | null = null
  const model = {
    uri: { toString: () => uri },
    getLineCount: () => lineCount,
    getLineMaxColumn: () => 80
  }
  const editor = {
    getModel: () => model,
    getContainerDomNode: () => container,
    layout: vi.fn(),
    restoreViewState: vi.fn((vs: { viewState: { firstPosition: { lineNumber: number } } }) => {
      restoredStates.push(vs)
      scrollTop = vs.viewState.firstPosition.lineNumber * 20
    }),
    saveViewState: vi.fn(() => ({
      cursorState: [
        {
          inSelectionMode: false,
          selectionStart: { lineNumber: 459, column: 3 },
          position: { lineNumber: 459, column: 3 }
        }
      ],
      viewState: {
        scrollLeft: 18,
        firstPosition: { lineNumber: 459, column: 1 },
        firstPositionDeltaTop: -5
      },
      contributionsState: {
        'editor.contrib.folding': {
          lineCount,
          collapsedRegions: [{ startLineNumber: 20, endLineNumber: 45 }]
        }
      }
    })),
    getScrollTop: () => scrollTop,
    getScrollLeft: () => 18,
    setScrollTop: vi.fn((v: number) => {
      scrollTop = v
    }),
    getSelections: () => [
      {
        selectionStartLineNumber: 459,
        selectionStartColumn: 3,
        positionLineNumber: 459,
        positionColumn: 3
      }
    ],
    focus: vi.fn(),
    onDidDispose: (cb: () => void) => {
      disposeCb = cb
      return { dispose: () => {} }
    }
  }
  return { editor, container, restoredStates, dispose: () => disposeCb?.() }
}

describe('WP3V r2 renderer view-state handoff regressions (C-E)', () => {
  beforeEach(() => {
    resetTabViewStateHandoffStore()
    resetTabViewModeOverrides()
    clearLiveEditorViewRegistry()
    clearCombinedDiffViewMemory()
    scrollTopCache.clear()
    combinedDiffViewPreferences.collapsed = null
    vi.stubGlobal('api', {
      ownership: {
        settleViewStateHandoff: vi.fn(async () => {}),
        queryPendingViewStateHandoffs: async () => ({ status: 'none' })
      }
    })
    useAppStore.setState({
      openFiles: [],
      unifiedTabsByWorktree: {},
      editorViewMode: {},
      markdownViewMode: {}
    })
  })
  afterEach(() => {
    cleanup()
    resetTabViewStateHandoffStore()
    resetTabViewModeOverrides()
    clearLiveEditorViewRegistry()
    clearCombinedDiffViewMemory()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('r2 C: cold-open reveal registers live Monaco capture without letting old handoff override navigation', () => {
    const file = makeEditFile('f-reveal', '/ws/reveal.ts')
    const tab = makeTab('tab-reveal', 'f-reveal', 'g1', 'editor')
    useAppStore.setState({
      openFiles: [file],
      unifiedTabsByWorktree: { [WS_KEY]: [tab] }
    })
    const contentKey = buildTabViewContentKey(file)!
    scrollTopCache.set('/ws/reveal.ts::tab-reveal', 0)
    receiveTabViewStateHandoff({
      v: 1,
      transferId: 'tx-stale-reveal',
      seq: 25,
      fromDoc: '1:0',
      toDoc: '2:0',
      workspaces: [WS],
      entries: [
        {
          handoffSeq: 25,
          ref: { display: WS, tabId: tab.id, entityId: file.id, kind: 'code', contentKey },
          mode: 'edit',
          anchor: { kind: 'code', firstVisibleLine: 12, firstVisibleDeltaTop: 0 }
        }
      ]
    })
    const fake = makeFakeMonaco('file:///ws/reveal.ts')
    const trackedEditor = {
      ...fake.editor,
      getPosition: () => ({ lineNumber: 459, column: 3 }),
      onDidChangeCursorPosition: () => ({ dispose: () => {} }),
      onDidScrollChange: () => ({ dispose: () => {} })
    }
    // Cold-open pending reveal path: installs tracking + discards old handoff, skips restoreMonacoViewState.
    const tracking = installMonacoViewStateTracking({
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the tracking fixture supplies the model, position, scroll and disposal hooks consumed here.
      editorInstance: trackedEditor as never,
      fileIdRef: { current: file.id },
      viewStateKey: '/ws/reveal.ts::tab-reveal',
      viewStateId: tab.id,
      passiveMirror: false,
      scrollThrottleTimerRef: { current: null },
      setEditorCursorLine: vi.fn()
    })
    resolveMountedEditorAutoFocus({
      fileId: file.id,
      worktreeId: WS_KEY,
      viewStateId: tab.id,
      suppressedBySiblingReveal: false,
      discardHandoff: true,
      autoFocusOwnerRef: { current: false }
    })
    expect(peekTabViewStateHandoff(WS, tab.id, contentKey)).toBeNull()
    const captured = captureTabViewStateSnapshots(useAppStore.getState(), { tabIds: [tab.id] }, [
      WS
    ])
    expect(captured).toHaveLength(1)
    expect(
      captured[0]?.anchor?.kind === 'code' ? captured[0].anchor.firstVisibleLine : undefined
    ).toBe(459)
    expect(
      captured[0]?.anchor?.kind === 'code'
        ? captured[0].anchor.selections?.[0]?.positionLineNumber
        : undefined
    ).toBe(459)
    tracking.liveViewSub.dispose()
  })

  it('r2 D/E: quotes Markdown source-line selector, waits for largeReady & non-zero height, and restores Combined Diff later section & all-expanded state', () => {
    // D1: Chromium-strict selector validation rejects unquoted numeric attribute values ([data-source-line=42]).
    const mdContainer = document.createElement('div')
    const strictPara = document.createElement('p')
    strictPara.dataset.sourceLine = '42'
    strictPara.getBoundingClientRect = () => new DOMRect(0, 600, 1, 60)
    mdContainer.append(strictPara)
    const rawQuerySelector = mdContainer.querySelector.bind(mdContainer)
    const seenSelectors: string[] = []
    vi.spyOn(mdContainer, 'querySelector').mockImplementation((sel: string) => {
      seenSelectors.push(sel)
      if (/\[data-source-line=\d+\]/.test(sel)) {
        throw new DOMException(`'${sel}' is not a valid selector.`, 'SyntaxError')
      }
      return rawQuerySelector(sel)
    })
    let scrollHeight = 0
    let clientHeight = 0
    Object.defineProperty(mdContainer, 'scrollHeight', {
      get: () => scrollHeight,
      configurable: true
    })
    Object.defineProperty(mdContainer, 'clientHeight', {
      get: () => clientHeight,
      configurable: true
    })
    mdContainer.getBoundingClientRect = () => new DOMRect(0, 0, 1, clientHeight)
    const rafQueue: FrameRequestCallback[] = []
    const requestFrame = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    const cancelFrame = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => {})
    let doneCount = 0
    const anchor = {
      kind: 'markdown' as const,
      sourceLine: 42,
      scrollFraction: 0.5,
      scrollTop: 600
    }
    runBoundedMarkdownScrollRestore(
      mdContainer,
      'md-key',
      () =>
        resolveMarkdownHandoffScrollTop({
          anchor,
          handoffContentVersion: undefined,
          currentContent: '# Doc\nline',
          container: mdContainer,
          bodyEl: mdContainer
        }),
      () => {
        doneCount += 1
      }
    )
    expect(doneCount).toBe(0)
    // Frame 1: content renders height 2000/400 -> restores 600 and finishes once.
    scrollHeight = 2000
    clientHeight = 400
    rafQueue.shift()?.(16)
    expect(mdContainer.scrollTop).toBe(600)
    expect(doneCount).toBe(1)
    expect(seenSelectors).toContain('[data-source-line="42"]')
    requestFrame.mockRestore()
    cancelFrame.mockRestore()

    // D2: large preview waits for largeReady + largeNavigationRef without falling back to 0-height scroll,
    // and user wheel/keyboard navigation before ready discards the pending handoff instead of letting ready pull back.
    const mdFile = makeEditFile('f-large-md', '/ws/large.md')
    const mdTab = makeTab('tab-large-md', 'f-large-md', 'g1', 'editor')
    const mdWheelTab = makeTab('tab-large-md-wheel', 'f-large-md', 'g1', 'editor')
    const mdKeyTab = makeTab('tab-large-md-key', 'f-large-md', 'g1', 'editor')
    const lateTab = makeTab('tab-large-md-late', 'f-large-md', 'g1', 'editor')
    useAppStore.setState({
      openFiles: [mdFile],
      unifiedTabsByWorktree: { [WS_KEY]: [mdTab, mdWheelTab, mdKeyTab, lateTab] }
    })
    const mdContent = '# Large\n## Target Section\nbody'
    const mdContentKey = buildTabViewContentKey(mdFile)!
    const runLargePreviewScenario = (
      tab: Tab,
      transferId: string,
      seq: number,
      scrollCacheKey: string,
      beforeReadyInput?: (root: HTMLDivElement, statusNode: HTMLParagraphElement) => void
    ) => {
      const deliver = () =>
        receiveTabViewStateHandoff({
          v: 1,
          transferId,
          seq,
          fromDoc: '1:0',
          toDoc: '2:0',
          workspaces: [WS],
          entries: [
            {
              handoffSeq: seq,
              ref: {
                display: WS,
                tabId: tab.id,
                entityId: mdFile.id,
                kind: 'markdown-preview',
                contentKey: mdContentKey
              },
              mode: 'markdown-preview',
              contentVersion: computeMarkdownContentVersion(mdContent),
              anchor: {
                kind: 'markdown',
                sourceLine: 42,
                headingSlug: 'target-section',
                scrollFraction: 0.4,
                scrollTop: 900
              }
            }
          ]
        })
      if (tab === lateTab) {
        noteFramedEditorTabsAdded(
          { unifiedTabsByWorktree: { [WS_KEY]: [mdTab, mdWheelTab, mdKeyTab] } },
          useAppStore.getState(),
          [WS_KEY]
        )
      } else {
        deliver()
      }
      const root = document.createElement('div')
      const statusNode = document.createElement('p')
      statusNode.setAttribute('role', 'status')
      statusNode.textContent = 'Preparing preview…'
      root.append(statusNode)
      const rootRef = { current: root }
      const bodyRef = { current: root }
      const largeNavRef: { current: VirtualMarkdownPreviewNavigation | null } = { current: null }
      const hook = renderHook(
        ({ largeReady }: { largeReady: boolean }) =>
          useMarkdownPreviewViewStateHandoff({
            fileId: mdFile.id,
            viewStateId: tab.id,
            scrollCacheKey,
            content: mdContent,
            rootRef,
            bodyRef,
            largePreview: true,
            largeReady,
            largeNavigationRef: largeNavRef,
            initialAnchor: null
          }),
        { initialProps: { largeReady: false } }
      )
      expect(peekTabViewStateHandoff(WS, tab.id, mdContentKey)).not.toBeNull()
      expect(root.scrollTop).toBe(0)
      beforeReadyInput?.(root, statusNode)
      if (tab === lateTab) {
        act(deliver)
      }
      const appliedTargets: { line: number | null; anchor: string | null } = {
        line: null,
        anchor: null
      }
      largeNavRef.current = {
        sourceLine: (line) => {
          appliedTargets.line = line
          root.scrollTop = line * 20
          return true
        },
        anchor: (id) => {
          appliedTargets.anchor = id
          root.scrollTop = 700
          return true
        },
        search: () => {}
      }
      hook.rerender({ largeReady: true })
      const suppressAfterReady = hook.result.current
      hook.unmount()
      return { root, appliedTargets, suppressAfterReady }
    }

    const restoredLarge = runLargePreviewScenario(mdTab, 'tx-large-md', 28, 'large-md-key')
    expect(restoredLarge.appliedTargets.line).toBe(42)
    expect(restoredLarge.root.scrollTop).toBe(840)
    expect(peekTabViewStateHandoff(WS, mdTab.id, mdContentKey)).toBeNull()
    expect(hasPendingOrAppliedViewStateHandoff(WS, mdTab.id)).toBe(true)

    const wheelLarge = runLargePreviewScenario(
      mdWheelTab,
      'tx-large-md-wheel',
      29,
      'large-md-wheel-key',
      (root) => {
        root.scrollTop = 180
        root.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true }))
        expect(peekTabViewStateHandoff(WS, mdWheelTab.id, mdContentKey)).toBeNull()
      }
    )
    expect(wheelLarge.root.scrollTop).toBe(180)
    expect(wheelLarge.appliedTargets).toEqual({ line: null, anchor: null })
    expect(peekTabViewStateHandoff(WS, mdWheelTab.id, mdContentKey)).toBeNull()
    expect(hasPendingOrAppliedViewStateHandoff(WS, mdWheelTab.id)).toBe(false)
    expect(wheelLarge.suppressAfterReady).toBe(false)

    const keyLarge = runLargePreviewScenario(
      mdKeyTab,
      'tx-large-md-key',
      30,
      'large-md-key-key',
      (root, statusNode) => {
        root.scrollTop = 260
        statusNode.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown', bubbles: true }))
        expect(peekTabViewStateHandoff(WS, mdKeyTab.id, mdContentKey)).toBeNull()
      }
    )
    expect(keyLarge.root.scrollTop).toBe(260)
    expect(keyLarge.appliedTargets).toEqual({ line: null, anchor: null })
    expect(peekTabViewStateHandoff(WS, mdKeyTab.id, mdContentKey)).toBeNull()
    expect(hasPendingOrAppliedViewStateHandoff(WS, mdKeyTab.id)).toBe(false)
    expect(keyLarge.suppressAfterReady).toBe(false)

    const late = runLargePreviewScenario(lateTab, 'tx-large-late', 31, 'large-late', (root) => {
      root.scrollTop = 210
      root.dispatchEvent(new WheelEvent('wheel', { deltaY: 210 }))
    })
    expect(late.root.scrollTop).toBe(210)
    expect(late.appliedTargets).toEqual({ line: null, anchor: null })

    // E: all-expanded Combined Diff sections emit explicit collapsed state (live + cache) and seed target baseline scrollTop=0.
    const section = (key: string, collapsed: boolean): DiffSection => ({
      key,
      path: key,
      status: 'modified',
      collapsed,
      loading: false,
      dirty: false,
      originalContent: '',
      modifiedContent: '',
      diffResult: null,
      largeDiffRenderLimit: null
    })
    const liveAllExpanded = buildCombinedDiffLiveAnchor({
      sections: [section('a.ts', false), section('b.ts', false)],
      scrollAnchor: { key: 'b.ts', offset: 40, fallbackKeys: [], scrollTop: 4800 },
      scrollTop: 4800
    })
    expect(liveAllExpanded?.collapsed).toEqual({ defaultCollapsed: false, overrideKeys: [] })

    const combFile: OpenFile = {
      ...makeDiffFile('f-comb', '/ws/combined'),
      diffSource: 'combined-uncommitted'
    }
    const combTab = makeTab('tab-comb', 'f-comb', 'g1', 'diff')
    useAppStore.setState({
      openFiles: [combFile],
      unifiedTabsByWorktree: { [WS_KEY]: [combTab] }
    })
    const combKey = `${combFile.id}::${combTab.id}`
    const lease = claimCombinedDiffView(combKey, WS_KEY)
    rememberCombinedDiffView(lease, {
      view: {
        entrySignature: 'e',
        gitStatusSignature: 'g',
        sections: [section('a.ts', false), section('later.ts', false)],
        sectionHeights: {},
        loadedIndices: [0, 1]
      },
      scrollAnchor: { key: 'later.ts', offset: 40, fallbackKeys: [], scrollTop: 4800 },
      scrollTop: 4800
    })
    const cachedComb = captureTabViewStateSnapshots(
      useAppStore.getState(),
      { tabIds: [combTab.id] },
      [WS]
    )
    expect(
      cachedComb[0]?.anchor?.kind === 'combined-diff' ? cachedComb[0].anchor.collapsed : undefined
    ).toEqual({ defaultCollapsed: false, overrideKeys: [] })
    releaseCombinedDiffView(lease)

    receiveTabViewStateHandoff({
      v: 1,
      transferId: 'tx-comb-e',
      seq: 29,
      fromDoc: '1:0',
      toDoc: '2:0',
      workspaces: [WS],
      entries: [{ ...cachedComb[0]!, handoffSeq: 29 }]
    })
    let targetSections = [section('a.ts', true), section('later.ts', true)]
    const scrollEl = document.createElement('div')
    scrollEl.scrollTop = 0
    const scrollAnchorRef: { current: VirtualizedScrollAnchor } = { current: null }
    const latestDomScrollAnchorRef: { current: VirtualizedScrollAnchor } = { current: null }
    const scrollOffsetRef = { current: 0 }
    let clampCount = 0
    renderHook(() =>
      useCombinedDiffViewStateHandoff({
        file: combFile,
        viewStateScopeId: combTab.id,
        sections: targetSections,
        sectionsRef: { current: targetSections },
        setSections: (next) => {
          targetSections = typeof next === 'function' ? next(targetSections) : next
        },
        anchors: {
          recordDomScrollAnchor: () => false,
          writeScrollAnchor: vi.fn(),
          recordVirtualScrollAnchor: vi.fn(),
          persistScrollAnchor: vi.fn(),
          scrollToSectionIndex: vi.fn()
        },
        scrollContainerRef: { current: scrollEl },
        scrollAnchorRef,
        latestDomScrollAnchorRef,
        scrollOffsetRef,
        memoryLeaseRef: { current: null },
        hasDirectScrollInput: () => false,
        setClampRestoreCount: (next) => {
          clampCount = typeof next === 'function' ? next(clampCount) : next
        }
      })
    )
    expect(targetSections.every((s: { collapsed: boolean }) => s.collapsed === false)).toBe(true)
    expect(combinedDiffViewPreferences.collapsed).toBeNull()
    expect(scrollAnchorRef.current?.key).toBe('later.ts')
    expect(scrollAnchorRef.current?.offset).toBe(40)
    // Matches useVirtualizedScrollAnchor.ts:273 anti-hijack guard: Math.abs(el.scrollTop - anchor.scrollTop) <= 1.
    expect(
      Math.abs(scrollEl.scrollTop - (scrollAnchorRef.current?.scrollTop ?? -1))
    ).toBeLessThanOrEqual(1)
    expect(scrollOffsetRef.current).toBe(4800)
    expect(clampCount).toBe(1)
  })

  it('keeps a Combined Diff user scroll when Order B delivery follows the input window', () => {
    vi.useFakeTimers()
    try {
      const combFile: OpenFile = {
        ...makeDiffFile('f-late', '/ws/late'),
        diffSource: 'combined-uncommitted'
      }
      const session = mountCombinedDiffV3Session({
        ws: WS,
        wsKey: WS_KEY,
        combFile,
        combTab: makeTab('late', combFile.id, 'g1', 'diff'),
        seq: 43,
        layoutFirst: true,
        targetOffset: 66.66666889190674
      })
      session.stepFrame(350)
      session.scrollAsUser(900)
      session.stepFrame(500)
      const userPosition = session.getScrollTop()
      expect(session.getSections()[1]?.collapsed).toBe(true)
      session.deliver()
      session.stepFrame(500)
      session.stepFrame(1000)
      expect(session.getScrollTop()).toBeCloseTo(userPosition, 0)
      expect(session.getSections()[1]?.collapsed).toBe(true)
      session.unmount()
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it('C15 V3-c: Move Back preserves Combined Diff intra-section offset (~67px) with bounded retry confirmation and user takeover priority', () => {
    vi.useFakeTimers()
    try {
      const targetOffset = 66.66666889190674
      const combFile: OpenFile = {
        ...makeDiffFile('f-comb-v3', '/ws/combined-v3'),
        diffSource: 'combined-uncommitted'
      }
      const combTab = makeTab('tab-comb-v3', 'f-comb-v3', 'g1', 'diff')
      const session = mountCombinedDiffV3Session({
        ws: WS,
        wsKey: WS_KEY,
        combFile,
        combTab,
        seq: 40,
        targetOffset
      })
      // First 300ms check fires before delayed scroll mounts sec-1, triggering bounded retry with stable updateScrollbar.
      session.stepFrame(350, { deferScroll: true })
      session.stepFrame(150, { resize: [0, 554] })
      session.stepFrame(200, { resize: [0, 574] })
      session.stepFrame(1000)
      expect(session.getSections().every((s) => !s.collapsed)).toBe(true)
      expect(session.getSec1Start()).toBe(574)
      expect(
        Math.abs(session.getScrollTop() - (session.getSec1Start() + targetOffset))
      ).toBeLessThanOrEqual(2)
      const persisted = readCombinedDiffViewMemory(session.viewStateKey)?.scrollAnchor
      expect(persisted?.key).toBe('unstaged:sec-1.ts')
      expect(Math.abs((persisted?.offset ?? -1) - targetOffset)).toBeLessThanOrEqual(2)
      expect(
        Math.abs((persisted?.scrollTop ?? -1) - (session.getSec1Start() + targetOffset))
      ).toBeLessThanOrEqual(2)
      const restoredTop = session.getScrollTop()
      expect
        .soft(readCombinedDiffViewSeed(session.viewStateKey, WS_KEY).scrollTop)
        .toBeCloseTo(restoredTop, 2)
      expect(vi.getTimerCount()).toBe(0)
      session.scrollAsUser(981)
      session.stepFrame(500)
      session.stepFrame(500, { resize: [0, 597] })
      session.stepFrame(500)
      const adjustedTop = session.getScrollTop()
      expect.soft(adjustedTop - session.getSec1Start()).toBeCloseTo(407, 0)
      expect
        .soft(readCombinedDiffViewSeed(session.viewStateKey, WS_KEY).scrollTop)
        .toBeCloseTo(adjustedTop, 2)
      session.unmount()
      expect
        .soft(readCombinedDiffViewSeed(session.viewStateKey, WS_KEY).scrollTop)
        .toBeCloseTo(adjustedTop, 2)

      // User takeover mid-retry cancels pending handoff restore and preserves user scroll across later row resize.
      const userSession = mountCombinedDiffV3Session({
        ws: WS,
        wsKey: WS_KEY,
        combFile,
        combTab,
        seq: 41,
        targetOffset
      })
      userSession.stepFrame(350, { deferScroll: true })
      userSession.scrollAsUser(900)
      userSession.stepFrame(500, { resize: [0, 580] })
      userSession.stepFrame(500)
      expect(userSession.getScrollTop()).toBeGreaterThanOrEqual(898)
      const userTop = userSession.getScrollTop()
      expect
        .soft(readCombinedDiffViewSeed(userSession.viewStateKey, WS_KEY).scrollTop)
        .toBeCloseTo(userTop, 2)
      expect(vi.getTimerCount()).toBe(0)
      userSession.unmount()
      expect
        .soft(readCombinedDiffViewSeed(userSession.viewStateKey, WS_KEY).scrollTop)
        .toBeCloseTo(userTop, 2)
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })
})
