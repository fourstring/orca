// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { editor as Monaco } from 'monaco-editor'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'
import { createGlobalSettingsFixture } from '../../../../../shared/settings/global-settings-test-fixture'
import {
  workspaceIdentityOf,
  type WorkspaceIdentity
} from '../../../../../shared/window-ownership/window-claim-types'
import type {
  PendingViewStateQueryResult,
  TabViewStateHandoffV1,
  TabViewStateSettlement
} from '../../../../../shared/window-ownership/tab-view-state-handoff'
import type { Tab } from '../../../../../shared/workspace-layout/tab-groups/tab-types'
import { useAppStore } from '@/store/index'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { combinedDiffViewPreferences } from '../combined-diff/remember-view/combined-diff-view-memory'
import {
  buildDiffViewStyleRefForFile,
  clearDiffViewStyle,
  readDiffViewStyle,
  setDiffViewStyle
} from '../diff/view-preferences/diff-view-style'
import {
  diffViewStateCache,
  editorSelectionCache,
  editorViewStateCache,
  scrollTopCache
} from '../model-lifetime/retention/editor-view-state-cache'
import { resolveCombinedDiffAnchorTarget } from './combined-diff-view-handoff'
import { hasDiffViewStateHandoffGuard } from './diff-view-state-handoff'
import { clearLiveEditorViewRegistry, registerLiveEditorView } from './live-editor-view-registry'
import {
  captureMarkdownAnchorFromDom,
  resolveMarkdownHandoffScrollTop
} from './markdown-anchor-dom'
import {
  buildMonacoCodeViewStateFromAnchor,
  buildMonacoDiffViewStateFromAnchor,
  extractDiffViewAnchorFromEditor
} from './monaco-anchor-codec'
import {
  discardMonacoViewStateHandoffOnReveal,
  restoreMonacoViewStateWithHandoff
} from './monaco-view-state-handoff'
import {
  buildTabViewModeRefForFile,
  readTabViewModeOverride,
  resetTabViewModeOverrides
} from './tab-view-mode-overrides'
import { captureTabViewStateSnapshots } from './tab-view-state-capture'
import { buildTabViewContentKey, computeMarkdownContentVersion } from './tab-view-state-content-key'
import {
  discardClosedTabViewStateHandoffs,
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
  const restoredStates: { viewState: { firstPosition: { lineNumber: number } } }[] = []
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
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only the model, view-state, input and disposal methods above are used by the restore path.
  const instance = editor as typeof editor & Monaco.IStandaloneCodeEditor
  return { editor: instance, container, restoredStates, dispose: () => disposeCb?.() }
}

describe('WP3V renderer view-state handoff regressions & invariants', () => {
  let settlements: TabViewStateSettlement[] = []
  let nextQueryResult: PendingViewStateQueryResult = { status: 'none' }

  beforeEach(() => {
    settlements = []
    nextQueryResult = { status: 'none' }
    resetTabViewStateHandoffStore()
    resetTabViewModeOverrides()
    clearLiveEditorViewRegistry()
    editorViewStateCache.clear()
    editorSelectionCache.clear()
    scrollTopCache.clear()
    diffViewStateCache.clear()
    combinedDiffViewPreferences.collapsed = null
    vi.stubGlobal('api', {
      ownership: {
        queryPendingViewStateHandoffs: vi.fn(async () => nextQueryResult),
        settleViewStateHandoff: vi.fn(async (s: TabViewStateSettlement) => {
          settlements.push(s)
        })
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
    resetTabViewStateHandoffStore()
    resetTabViewModeOverrides()
    clearLiveEditorViewRegistry()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('reproduces and fixes baseline 459->target and move-back 190->source (stale 459 cache must not pull back), plus sibling split isolation & non-target PDF skip', async () => {
    const file = makeEditFile('f-long', '/ws/long.ts')
    const pdfFile = makeEditFile('f-pdf', '/ws/doc.pdf')
    const tab = makeTab('tab-long', 'f-long')
    const siblingTab = makeTab('tab-sibling', 'f-long', 'g2')
    const pdfTab = makeTab('tab-pdf', 'f-pdf')
    useAppStore.setState({
      openFiles: [file, pdfFile],
      unifiedTabsByWorktree: { [WS_KEY]: [tab, siblingTab, pdfTab] }
    })

    // 1. Source live Monaco is at line 459 (scrollTopCache still stale at 0 because debounce hasn't fired).
    scrollTopCache.set('/ws/long.ts::tab-long', 0)
    const srcMonaco = makeFakeMonaco('file:///ws/long.ts')
    const unreg = registerLiveEditorView('f-long', 'tab-long', () => ({
      kind: 'code',
      mode: 'edit',
      anchor: {
        kind: 'code',
        firstVisibleLine: 459,
        firstVisibleDeltaTop: -5,
        scrollLeft: 18,
        selections: [
          {
            selectionStartLineNumber: 459,
            selectionStartColumn: 3,
            positionLineNumber: 459,
            positionColumn: 3
          }
        ],
        foldedRanges: [{ startLineNumber: 20, endLineNumber: 45 }]
      }
    }))
    // A throwing sibling reader must never break capture of tab-long.
    const unregBroken = registerLiveEditorView('f-long', 'tab-sibling', () => {
      throw new Error('broken sibling')
    })
    const snapshots = captureTabViewStateSnapshots(
      useAppStore.getState(),
      { keys: new Set([WS_KEY]), tabIds: ['tab-long', 'tab-sibling', 'tab-pdf'] },
      [WS]
    )
    unreg()
    unregBroken()
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0]!.ref.tabId).toBe('tab-long')
    expect(
      snapshots[0]!.anchor?.kind === 'code' ? snapshots[0]!.anchor.firstVisibleLine : undefined
    ).toBe(459)

    // 2. Target mounts via Order B (frame arrives before push -> queries pending handoffs).
    const siblingCacheKey = JSON.stringify(['/ws/long.ts::tab-sibling', 'file:///ws/long.ts'])
    const siblingOriginalState = buildMonacoCodeViewStateFromAnchor(
      { firstVisibleLine: 12, firstVisibleDeltaTop: 0 },
      srcMonaco.editor.getModel()
    )
    editorViewStateCache.set(siblingCacheKey, siblingOriginalState)
    nextQueryResult = {
      status: 'entries',
      handoffs: [
        {
          v: 1,
          transferId: 'tx-pop',
          seq: 1,
          fromDoc: '1:0',
          toDoc: '2:0',
          workspaces: [WS],
          entries: [{ ...snapshots[0]!, handoffSeq: 1 }]
        }
      ]
    }
    noteFramedEditorTabsAdded({ unifiedTabsByWorktree: {} }, useAppStore.getState(), [WS_KEY])
    const targetMonaco = makeFakeMonaco('file:///ws/long.ts')
    const fallback = vi.fn()
    restoreMonacoViewStateWithHandoff({
      editorInstance: targetMonaco.editor,
      fileId: 'f-long',
      viewStateKey: '/ws/long.ts::tab-long',
      viewStateId: 'tab-long',
      restoreFallback: fallback
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(fallback).not.toHaveBeenCalled()
    expect(targetMonaco.restoredStates).toHaveLength(1)
    expect(targetMonaco.restoredStates[0]?.viewState.firstPosition.lineNumber).toBe(459)
    // Sibling split pane cache on the same model must remain untouched!
    expect(editorViewStateCache.get(siblingCacheKey)).toBe(siblingOriginalState)
    expect(settlements.at(-1)).toMatchObject({ transferId: 'tx-pop', seq: 1, outcome: 'consumed' })
    targetMonaco.dispose()

    // 3. Move Back: source still has stale 459 in editorViewStateCache & scrollTopCache, but newest handoff carries 190!
    const moveBackHandoff: TabViewStateHandoffV1 = {
      v: 1,
      transferId: 'tx-back',
      seq: 2,
      fromDoc: '2:0',
      toDoc: '1:0',
      workspaces: [WS],
      entries: [
        {
          handoffSeq: 2,
          ref: {
            display: WS,
            tabId: 'tab-long',
            entityId: 'f-long',
            kind: 'code',
            contentKey: buildTabViewContentKey(file)!
          },
          mode: 'edit',
          anchor: {
            kind: 'code',
            firstVisibleLine: 190,
            firstVisibleDeltaTop: 0,
            selections: [
              {
                selectionStartLineNumber: 190,
                selectionStartColumn: 1,
                positionLineNumber: 190,
                positionColumn: 1
              }
            ]
          }
        }
      ]
    }
    receiveTabViewStateHandoff(moveBackHandoff)
    const backMonaco = makeFakeMonaco('file:///ws/long.ts')
    const backFallback = vi.fn()
    restoreMonacoViewStateWithHandoff({
      editorInstance: backMonaco.editor,
      fileId: 'f-long',
      viewStateKey: '/ws/long.ts::tab-long',
      viewStateId: 'tab-long',
      restoreFallback: backFallback
    })
    expect(backFallback).not.toHaveBeenCalled()
    expect(backMonaco.restoredStates[0]?.viewState.firstPosition.lineNumber).toBe(190)
    expect(
      editorViewStateCache.get(JSON.stringify(['/ws/long.ts::tab-long', 'file:///ws/long.ts']))
        ?.viewState.firstPosition.lineNumber
    ).toBe(190)
    backMonaco.dispose()
  })

  it('preserves explicit WP2 diffStyle without copying global default, survives explicit reveal, and isolates Changes mode per tab', () => {
    const diffFile = makeDiffFile('f-diff-src', '/ws/app.ts')
    const diffTab = makeTab('tab-diff', 'f-diff-src', 'g1', 'diff')
    const editFile = makeEditFile('f-edit', '/ws/mod.ts')
    const editTabA = makeTab('tab-a', 'f-edit', 'g1', 'editor')
    const editTabB = makeTab('tab-b', 'f-edit', 'g2', 'editor')
    useAppStore.setState({
      openFiles: [diffFile, editFile],
      unifiedTabsByWorktree: { [WS_KEY]: [diffTab, editTabA, editTabB] },
      settings: createGlobalSettingsFixture({ diffDefaultView: 'side-by-side' })
    })

    // 1. Without explicit override, global diffDefaultView is NOT copied into snapshot!
    diffViewStateCache.set(`${diffFile.id}::tab-diff`, { original: null, modified: null })
    const defaultOnly = captureTabViewStateSnapshots(
      useAppStore.getState(),
      { tabIds: ['tab-diff'] },
      [WS]
    )
    expect(defaultOnly).toHaveLength(0)

    // 2. With explicit WP2 override on source, capture carries it; twin-host rekeyed target rebuilds target ref & keeps diffStyle even when explicit reveal discards position!
    const srcStyleRef = buildDiffViewStyleRefForFile(diffFile, 'tab-diff', {
      tab: diffTab,
      display: WS,
      kind: 'single-diff'
    })!
    setDiffViewStyle(srcStyleRef, 'side-by-side')
    const withExplicit = captureTabViewStateSnapshots(
      useAppStore.getState(),
      { tabIds: ['tab-diff'] },
      [WS]
    )
    clearDiffViewStyle(srcStyleRef)
    expect(withExplicit[0]?.diffStyle).toBe('side-by-side')

    // Target has rekeyed file.id ('f-diff-target') while keeping tabId/display/contentKey.
    const targetDiffFile = makeDiffFile('f-diff-target', '/ws/app.ts')
    const targetDiffTab = makeTab('tab-diff', 'f-diff-target', 'g1', 'diff')
    useAppStore.setState({
      openFiles: [targetDiffFile, editFile],
      unifiedTabsByWorktree: { [WS_KEY]: [targetDiffTab, editTabA, editTabB] }
    })
    receiveTabViewStateHandoff({
      v: 1,
      transferId: 'tx-diff',
      seq: 10,
      fromDoc: '1:0',
      toDoc: '2:0',
      workspaces: [WS],
      entries: [{ ...withExplicit[0]!, handoffSeq: 10 }]
    })
    const targetStyleRef = buildDiffViewStyleRefForFile(targetDiffFile, 'tab-diff', {
      tab: targetDiffTab,
      display: WS,
      kind: 'single-diff'
    })!
    expect(readDiffViewStyle(targetStyleRef)).toBe('side-by-side')
    expect(hasDiffViewStateHandoffGuard('f-diff-target', 'tab-diff')).toBe(true)
    // Explicit navigation discards position handoff ONLY; explicit diffStyle survives!
    discardMonacoViewStateHandoffOnReveal('f-diff-target', 'tab-diff')
    expect(readDiffViewStyle(targetStyleRef)).toBe('side-by-side')
    clearDiffViewStyle(targetStyleRef)

    // 3. Changes mode override applies strictly to tab-a, never mutating sibling tab-b or file-level editorViewMode!
    receiveTabViewStateHandoff({
      v: 1,
      transferId: 'tx-changes',
      seq: 11,
      fromDoc: '1:0',
      toDoc: '2:0',
      workspaces: [WS],
      entries: [
        {
          handoffSeq: 11,
          ref: {
            display: WS,
            tabId: 'tab-a',
            entityId: editFile.id,
            kind: 'changes',
            contentKey: buildTabViewContentKey(editFile)!
          },
          mode: 'changes'
        }
      ]
    })
    expect(useAppStore.getState().editorViewMode[editFile.id]).toBeUndefined()
    expect(
      readTabViewModeOverride(buildTabViewModeRefForFile(editFile, 'tab-a', WS)!)?.editorViewMode
    ).toBe('changes')
    expect(
      readTabViewModeOverride(buildTabViewModeRefForFile(editFile, 'tab-b', WS)!)
    ).toBeUndefined()
  })

  it('resolves Combined Diff anchors without mutating global collapse prefs, and degrades Markdown safely on contentVersion change', () => {
    const sections = ['a.ts', 'b.ts'].map((key) => ({
      key,
      path: key,
      status: 'modified',
      collapsed: false,
      loading: false,
      dirty: false,
      originalContent: '',
      modifiedContent: '',
      diffResult: null,
      largeDiffRenderLimit: null
    }))
    const resolved = resolveCombinedDiffAnchorTarget(sections, {
      kind: 'combined-diff',
      sectionKey: 'removed.ts',
      sectionOffset: 80,
      fallbackKeys: ['b.ts'],
      scrollTop: 420,
      collapsed: { defaultCollapsed: false, overrideKeys: ['a.ts'] }
    })
    expect(resolved.scrollAnchor).toEqual({
      key: 'b.ts',
      offset: 0,
      fallbackKeys: [],
      scrollTop: 420
    })
    expect(combinedDiffViewPreferences.collapsed).toBeNull()

    // Markdown DOM capture + same-version vs changed-version verifiable heading degradation.
    const container = document.createElement('div')
    Object.defineProperty(container, 'scrollHeight', { value: 2000, configurable: true })
    Object.defineProperty(container, 'clientHeight', { value: 400, configurable: true })
    container.scrollTop = 600
    container.getBoundingClientRect = () => new DOMRect(0, 100, 1, 400)
    const heading = document.createElement('h2')
    heading.textContent = 'Architecture'
    heading.getBoundingClientRect = () => new DOMRect(0, 110, 1, 30)
    const para = document.createElement('p')
    para.dataset.sourceLine = '42'
    para.getBoundingClientRect = () => new DOMRect(0, 80, 1, 80)
    container.append(heading, para)

    const anchor = captureMarkdownAnchorFromDom(container, container)!
    expect(anchor.headingSlug).toBe('architecture')
    expect(anchor.sourceLine).toBe(42)
    expect(anchor.blockOffset).toBe(20)

    const mdV1 = '# Doc\n## Architecture\ncontent'
    const mdV2SameHeading = '# Doc\nIntro\n## Architecture\nupdated'
    const mdV2NoHeading = '# Doc\n## Completely Renamed\nupdated'
    const v1 = computeMarkdownContentVersion(mdV1)
    const rawQuerySelector = container.querySelector.bind(container)
    const seenSelectors: string[] = []
    vi.spyOn(container, 'querySelector').mockImplementation((sel: string) => {
      seenSelectors.push(sel)
      if (/\[data-source-line=\d+\]/.test(sel)) {
        throw new DOMException(`'${sel}' is not a valid selector.`, 'SyntaxError')
      }
      return rawQuerySelector(sel)
    })
    expect(
      resolveMarkdownHandoffScrollTop({
        anchor,
        handoffContentVersion: v1,
        currentContent: mdV1,
        container,
        bodyEl: container
      })
    ).toBe(600)
    expect(seenSelectors).toContain('[data-source-line="42"]')
    // Changed contentVersion with verifiable heading still restores heading location:
    expect(
      resolveMarkdownHandoffScrollTop({
        anchor,
        handoffContentVersion: v1,
        currentContent: mdV2SameHeading,
        container,
        bodyEl: container
      })
    ).toBe(598)
    // Changed contentVersion with missing heading degrades safely to null (never jumps to stale scrollTop 600!):
    heading.textContent = 'Completely Renamed'
    expect(
      resolveMarkdownHandoffScrollTop({
        anchor,
        handoffContentVersion: v1,
        currentContent: mdV2NoHeading,
        container,
        bodyEl: container
      })
    ).toBeNull()
  })

  it('keeps the returning tab’s query independent of a retired arrival and its same-file survivor', async () => {
    const file = makeEditFile('shared', '/ws/shared.ts')
    const survivor = makeTab('existing', file.id)
    const moving = makeTab('moving', file.id, 'g2')
    const alone = { [WS_KEY]: [survivor] }
    const together = { [WS_KEY]: [survivor, moving] }
    const first = Promise.withResolvers<PendingViewStateQueryResult>()
    const second = Promise.withResolvers<PendingViewStateQueryResult>()
    const query = window.api.ownership?.queryPendingViewStateHandoffs
    if (!query) {
      throw new Error('Missing handoff query fixture')
    }
    vi.mocked(query).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const contentKey = buildTabViewContentKey(file)!
    const snapshot = (tab: Tab, seq: number, line: number): TabViewStateHandoffV1 => ({
      v: 1,
      transferId: `move-${seq}`,
      seq,
      fromDoc: '2:0',
      toDoc: '1:0',
      workspaces: [WS],
      entries: [
        {
          handoffSeq: seq,
          ref: { display: WS, tabId: tab.id, entityId: file.id, kind: 'code', contentKey },
          mode: 'edit',
          anchor: { kind: 'code', firstVisibleLine: line, firstVisibleDeltaTop: 0 }
        }
      ]
    })
    const arrive = () => {
      useAppStore.setState({ openFiles: [file], unifiedTabsByWorktree: together })
      noteFramedEditorTabsAdded({ unifiedTabsByWorktree: alone }, useAppStore.getState(), [WS_KEY])
    }
    arrive()
    receiveTabViewStateHandoff(snapshot(survivor, 10, 25))
    useAppStore.setState({ unifiedTabsByWorktree: alone })
    discardClosedTabViewStateHandoffs(together, alone)
    arrive()
    first.resolve({ status: 'entries', handoffs: [snapshot(moving, 11, 310)] })
    await first.promise
    await Promise.resolve()
    await Promise.resolve()
    expect(peekTabViewStateHandoff(WS, moving.id, contentKey)).toBe('querying')
    second.resolve({ status: 'entries', handoffs: [snapshot(moving, 12, 190)] })
    await second.promise
    receiveTabViewStateHandoff(snapshot(moving, 11, 310))
    const captured = captureTabViewStateSnapshots(
      useAppStore.getState(),
      { tabIds: [moving.id, survivor.id] },
      [WS]
    )
    expect(captured.find((s) => s.ref.tabId === moving.id)?.anchor).toMatchObject({
      firstVisibleLine: 190
    })
    expect(captured.find((s) => s.ref.tabId === survivor.id)?.anchor).toMatchObject({
      firstVisibleLine: 25
    })
  })

  it('cancels handoff on user input, preserves unmounted A->B->A handoff over stale cache, and round-trips dual-side Diff anchors with activeSide and hunkAnchor', () => {
    const file = makeEditFile('f-bounce', '/ws/bounce.ts')
    const tab = makeTab('tab-bounce', 'f-bounce')
    useAppStore.setState({
      openFiles: [file],
      unifiedTabsByWorktree: { [WS_KEY]: [tab] }
    })
    const contentKey = buildTabViewContentKey(file)!

    // 1. Unmounted A->B->A bounce: B has stale local scrollTop=50, receives unconsumed handoff at line 310, then immediately releases before mounting.
    scrollTopCache.set('/ws/bounce.ts::tab-bounce', 50)
    receiveTabViewStateHandoff({
      v: 1,
      transferId: 'tx-ab',
      seq: 20,
      fromDoc: '1:0',
      toDoc: '2:0',
      workspaces: [WS],
      entries: [
        {
          handoffSeq: 20,
          ref: { display: WS, tabId: 'tab-bounce', entityId: 'f-bounce', kind: 'code', contentKey },
          mode: 'edit',
          anchor: { kind: 'code', firstVisibleLine: 310, firstVisibleDeltaTop: -3 }
        }
      ]
    })
    const bounced = captureTabViewStateSnapshots(
      useAppStore.getState(),
      { tabIds: ['tab-bounce'] },
      [WS]
    )
    expect(
      bounced[0]?.anchor?.kind === 'code' ? bounced[0].anchor.firstVisibleLine : undefined
    ).toBe(310)

    // 2. User keydown while querying cancels late handoff so user input always wins.
    resetTabViewStateHandoffStore()
    noteFramedEditorTabsAdded({ unifiedTabsByWorktree: {} }, useAppStore.getState(), [WS_KEY])
    const targetMonaco = makeFakeMonaco('file:///ws/bounce.ts')
    restoreMonacoViewStateWithHandoff({
      editorInstance: targetMonaco.editor,
      fileId: 'f-bounce',
      viewStateKey: '/ws/bounce.ts::tab-bounce',
      viewStateId: 'tab-bounce',
      restoreFallback: vi.fn()
    })
    targetMonaco.container.dispatchEvent(new Event('keydown'))
    receiveTabViewStateHandoff({
      v: 1,
      transferId: 'tx-late',
      seq: 21,
      fromDoc: '1:0',
      toDoc: '2:0',
      workspaces: [WS],
      entries: [
        {
          handoffSeq: 21,
          ref: { display: WS, tabId: 'tab-bounce', entityId: 'f-bounce', kind: 'code', contentKey },
          mode: 'edit',
          anchor: { kind: 'code', firstVisibleLine: 400, firstVisibleDeltaTop: 0 }
        }
      ]
    })
    expect(targetMonaco.restoredStates).toHaveLength(0)
    targetMonaco.dispose()
    expect(peekTabViewStateHandoff(WS, tab.id, contentKey)).toBeNull()
    expect(settlements.at(-1)).toMatchObject({ transferId: 'tx-late', outcome: 'discarded' })

    // 3. Dual-side Diff anchor extraction & clamped reconstruction preserves original/modified, activeSide, and hunkAnchor.
    const fakeOrigModel = { getLineCount: () => 200, getLineMaxColumn: () => 80 }
    const fakeModModel = { getLineCount: () => 250, getLineMaxColumn: () => 80 }
    const fakeDiffEditor = {
      getModel: () => ({ original: fakeOrigModel, modified: fakeModModel }),
      saveViewState: () => ({
        original: {
          cursorState: [
            {
              inSelectionMode: false,
              selectionStart: { lineNumber: 80, column: 2 },
              position: { lineNumber: 80, column: 2 }
            }
          ],
          viewState: {
            scrollLeft: 10,
            firstPosition: { lineNumber: 75, column: 1 },
            firstPositionDeltaTop: -4
          },
          contributionsState: {}
        },
        modified: {
          cursorState: [
            {
              inSelectionMode: false,
              selectionStart: { lineNumber: 95, column: 4 },
              position: { lineNumber: 95, column: 4 }
            }
          ],
          viewState: {
            scrollLeft: 14,
            firstPosition: { lineNumber: 90, column: 1 },
            firstPositionDeltaTop: -2
          },
          contributionsState: {}
        }
      }),
      getOriginalEditor: () => ({
        getScrollTop: () => 1400,
        getSelections: () => [],
        hasTextFocus: () => true
      }),
      getModifiedEditor: () => ({
        getScrollTop: () => 1800,
        getSelections: () => [],
        hasTextFocus: () => false
      }),
      getLineChanges: () => [
        { originalStartLineNumber: 12, modifiedStartLineNumber: 15 },
        { originalStartLineNumber: 78, modifiedStartLineNumber: 92 }
      ]
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: extraction reads only the supplied models, saved panes, focus, line changes and scroll values.
    const diffAnchor = extractDiffViewAnchorFromEditor(fakeDiffEditor as never)!
    expect(diffAnchor.activeSide).toBe('original')
    expect(diffAnchor.original?.firstVisibleLine).toBe(75)
    expect(diffAnchor.modified?.firstVisibleLine).toBe(90)
    expect(diffAnchor.hunkAnchor).toEqual({
      hunkIndex: 1,
      originalStartLine: 78,
      modifiedStartLine: 92
    })
    const rebuilt = buildMonacoDiffViewStateFromAnchor(diffAnchor, fakeOrigModel, fakeModModel)!
    expect(rebuilt.original?.viewState.firstPosition.lineNumber).toBe(75)
    expect(rebuilt.modified?.viewState.firstPosition.lineNumber).toBe(90)
  })
})
