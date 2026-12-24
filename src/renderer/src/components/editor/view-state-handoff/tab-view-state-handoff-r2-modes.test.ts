// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'
import {
  workspaceIdentityOf,
  type WorkspaceIdentity
} from '../../../../../shared/window-ownership/window-claim-types'
import type { TabViewStateSettlement } from '../../../../../shared/window-ownership/tab-view-state-handoff'
import type { Tab } from '../../../../../shared/workspace-layout/tab-groups/tab-types'
import { useAppStore } from '@/store/index'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import {
  buildDiffViewStyleRefForFile,
  clearDiffViewStyle,
  readDiffViewStyle,
  setDiffViewStyle
} from '../diff/view-preferences/diff-view-style'
import {
  restoreDiffViewStateWhileLayoutSettles,
  snapshotDiffViewState
} from '../diff/monaco-view/diff-view-state-restore'
import {
  diffViewStateCache,
  editorSelectionCache,
  editorViewStateCache,
  scrollTopCache
} from '../model-lifetime/retention/editor-view-state-cache'
import { handleTerminalWorkspaceEditorShortcut } from '../../terminal/keyboard-shortcuts/terminal-workspace-editor-shortcuts'
import {
  diffViewAnchorMetaCache,
  installDiffViewerViewStateHandoff
} from './diff-view-state-handoff'
import { clearLiveEditorViewRegistry, registerLiveEditorView } from './live-editor-view-registry'
import { restoreMonacoViewStateWithHandoff } from './monaco-view-state-handoff'
import {
  buildTabViewModeRefForFile,
  readTabViewModeOverride,
  resetTabViewModeOverrides,
  setTabViewModeOverride
} from './tab-view-mode-overrides'
import { captureTabViewStateSnapshots } from './tab-view-state-capture'
import { buildTabViewContentKey } from './tab-view-state-content-key'
import {
  discardClosedTabViewStateHandoffs,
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

describe('WP3V r2 renderer view-state handoff regressions (F-I)', () => {
  let settlements: TabViewStateSettlement[] = []
  beforeEach(() => {
    settlements = []
    resetTabViewStateHandoffStore()
    resetTabViewModeOverrides()
    clearLiveEditorViewRegistry()
    editorViewStateCache.clear()
    editorSelectionCache.clear()
    scrollTopCache.clear()
    diffViewStateCache.clear()
    diffViewAnchorMetaCache.clear()
    vi.stubGlobal('api', {
      ownership: {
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

  it('r2 F/G: round-trips Edit over stale file-level Changes, preserves wrong-surface anchors, toggles active tab via shortcut, and keeps non-shown Changes diffStyle', () => {
    const file = makeEditFile('f-fg', '/ws/fg.ts')
    const tabA = makeTab('tab-fg-a', 'f-fg', 'g1', 'editor')
    const tabB = makeTab('tab-fg-b', 'f-fg', 'g2', 'editor')
    useAppStore.setState({
      openFiles: [file],
      unifiedTabsByWorktree: { [WS_KEY]: [tabA, tabB] },
      editorViewMode: { [file.id]: 'changes' },
      activeView: 'terminal',
      activeTabType: 'editor',
      activeFileId: file.id,
      activeWorktreeId: WS_KEY,
      gitStatusByWorktree: { [WS_KEY]: [{ path: 'fg.ts', status: 'modified', area: 'unstaged' }] },
      getActiveTab: () => tabA
    })

    // G: explicit Changes diffStyle set while currently in Edit mode must be captured & restored without forcing Changes mode.
    const changesStyleRef = buildDiffViewStyleRefForFile(file, tabA.id, {
      tab: tabA,
      display: WS,
      kind: 'changes'
    })!
    setDiffViewStyle(changesStyleRef, 'side-by-side')
    const modeRefA = buildTabViewModeRefForFile(file, tabA.id, WS)!
    setTabViewModeOverride(modeRefA, { editorViewMode: 'edit' })
    const unregLive = registerLiveEditorView(file.id, tabA.id, () => ({
      kind: 'code',
      mode: 'edit',
      anchor: { kind: 'code', firstVisibleLine: 88, firstVisibleDeltaTop: 0 }
    }))
    const capturedEditWithStyle = captureTabViewStateSnapshots(
      useAppStore.getState(),
      { tabIds: [tabA.id] },
      [WS]
    )
    unregLive()
    clearDiffViewStyle(changesStyleRef)
    resetTabViewModeOverrides()
    expect(capturedEditWithStyle[0]?.mode).toBe('edit')
    expect(capturedEditWithStyle[0]?.diffStyle).toBe('side-by-side')

    // G cache branch: unmounted Edit tab with explicit Changes diffStyle & zero Monaco cache still captures diffStyle!
    setTabViewModeOverride(modeRefA, { editorViewMode: 'edit' })
    setDiffViewStyle(changesStyleRef, 'inline')
    const cachedEditWithStyle = captureTabViewStateSnapshots(
      useAppStore.getState(),
      { tabIds: [tabA.id] },
      [WS]
    )
    clearDiffViewStyle(changesStyleRef)
    resetTabViewModeOverrides()
    expect(cachedEditWithStyle[0]?.mode).toBe('edit')
    expect(cachedEditWithStyle[0]?.diffStyle).toBe('inline')

    // F: return to A where stale file-level editorViewMode is 'changes' -> Edit handoff overrides to 'edit' AND restores Changes diffStyle without switching to 'changes'!
    receiveTabViewStateHandoff({
      v: 1,
      transferId: 'tx-fg-back',
      seq: 30,
      fromDoc: '2:0',
      toDoc: '1:0',
      workspaces: [WS],
      entries: [{ ...capturedEditWithStyle[0]!, handoffSeq: 30 }]
    })
    expect(readTabViewModeOverride(modeRefA)?.editorViewMode).toBe('edit')
    expect(readDiffViewStyle(changesStyleRef)).toBe('side-by-side')
    clearDiffViewStyle(changesStyleRef)

    // Wrong-surface mount: DiffViewer mounting temporarily while 'code' anchor is pending must NOT consume it!
    const diffFallback = vi.fn(() => null)
    const tempDiff = {
      getModel: () => ({
        original: { getLineCount: () => 200, getLineMaxColumn: () => 80 },
        modified: { getLineCount: () => 200, getLineMaxColumn: () => 80 }
      }),
      getContainerDomNode: () => document.createElement('div'),
      getOriginalEditor: () => ({ focus: vi.fn(), hasTextFocus: () => false }),
      getModifiedEditor: () => ({ focus: vi.fn(), hasTextFocus: () => false }),
      onDidDispose: () => ({ dispose: () => {} })
    }
    const dispDiff = installDiffViewerViewStateHandoff({
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the code-only handoff skips Diff restore after checking the supplied model and lifecycle.
      diffEditor: tempDiff as never,
      editable: true,
      modelKey: 'k-fg',
      modelOwnerKey: file.id,
      viewStateId: tabA.id,
      canFocus: () => false,
      restoreSettling: () => ({ dispose: () => {} }),
      fallbackRestore: diffFallback
    })
    dispDiff?.dispose()
    expect(diffFallback).not.toHaveBeenCalled()
    expect(peekTabViewStateHandoff(WS, tabA.id, buildTabViewContentKey(file))).not.toBeNull()

    // Opposite wrong-surface mount: Monaco mounting temporarily while 'diff' anchor is pending must NOT consume it!
    receiveTabViewStateHandoff({
      v: 1,
      transferId: 'tx-fg-changes',
      seq: 31,
      fromDoc: '1:0',
      toDoc: '2:0',
      workspaces: [WS],
      entries: [
        {
          handoffSeq: 31,
          ref: {
            display: WS,
            tabId: tabA.id,
            entityId: file.id,
            kind: 'changes',
            contentKey: buildTabViewContentKey(file)!
          },
          mode: 'changes',
          anchor: {
            kind: 'diff',
            activeSide: 'original',
            original: { firstVisibleLine: 60 },
            modified: { firstVisibleLine: 65 }
          }
        }
      ]
    })
    const tempMonaco = makeFakeMonaco('file:///ws/fg.ts')
    const monacoFallback = vi.fn()
    restoreMonacoViewStateWithHandoff({
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: this temporary code surface only installs input, capture and disposal hooks for a Diff handoff.
      editorInstance: tempMonaco.editor as never,
      fileId: file.id,
      viewStateKey: '/ws/fg.ts::tab-fg-a',
      viewStateId: tabA.id,
      restoreFallback: monacoFallback
    })
    expect(monacoFallback).not.toHaveBeenCalled()
    expect(peekTabViewStateHandoff(WS, tabA.id, buildTabViewContentKey(file))).not.toBeNull()
    tempMonaco.dispose()

    // F shortcut: moved Changes tab (per-tab override 'changes', file-level undefined) toggles ONLY active tabA to 'edit', leaving sibling tabB untouched!
    resetTabViewModeOverrides()
    useAppStore.setState({ editorViewMode: {} })
    setTabViewModeOverride(modeRefA, { editorViewMode: 'changes' })
    const modeRefB = buildTabViewModeRefForFile(file, tabB.id, WS)!
    const evt = new KeyboardEvent('keydown', { key: 'd', cancelable: true })
    const handled = handleTerminalWorkspaceEditorShortcut({
      event: evt,
      floatingWorkspaceFocused: false,
      matchShortcut: (id) => id === 'editor.toggleChangesView',
      notifyTerminalCapture: vi.fn()
    })
    expect(handled).toBe(true)
    expect(readTabViewModeOverride(modeRefA)?.editorViewMode).toBe('edit')
    expect(readTabViewModeOverride(modeRefB)).toBeUndefined()
    expect(useAppStore.getState().editorViewMode[file.id]).toBeUndefined()
  })

  it('r2 H: retains matched background tab handoff past 60s, settles desktop immediately, cleans on close, and keeps 60s TTL for unmatched entries', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
      const file = makeEditFile('f-bg', '/ws/bg.ts')
      const bgTab = makeTab('tab-bg', 'f-bg', 'g1', 'editor')
      useAppStore.setState({
        openFiles: [file],
        unifiedTabsByWorktree: { [WS_KEY]: [bgTab] }
      })
      const contentKey = buildTabViewContentKey(file)!
      // Matched background tab + unmatched orphan entry.
      receiveTabViewStateHandoff({
        v: 1,
        transferId: 'tx-bg',
        seq: 40,
        fromDoc: '1:0',
        toDoc: '2:0',
        workspaces: [WS],
        entries: [
          {
            handoffSeq: 40,
            ref: { display: WS, tabId: 'tab-bg', entityId: file.id, kind: 'code', contentKey },
            mode: 'edit',
            anchor: { kind: 'code', firstVisibleLine: 240, firstVisibleDeltaTop: 0 }
          },
          {
            handoffSeq: 41,
            ref: {
              display: WS,
              tabId: 'tab-unmatched',
              entityId: file.id,
              kind: 'code',
              contentKey
            },
            mode: 'edit',
            anchor: { kind: 'code', firstVisibleLine: 99, firstVisibleDeltaTop: 0 }
          }
        ]
      })
      // Matched tab settles desktop transient storage immediately on layout match.
      expect(settlements.some((s) => s.tabId === 'tab-bg' && s.outcome === 'consumed')).toBe(true)

      // Advance 75 seconds (> 60s TTL).
      vi.advanceTimersByTime(75_000)
      // Unmatched entry expires at 60s TTL; matched background tab survives!
      expect(peekTabViewStateHandoff(WS, 'tab-unmatched', contentKey)).toBeNull()
      expect(peekTabViewStateHandoff(WS, 'tab-bg', contentKey)).not.toBeNull()

      // Closing the background tab cleans up its local matched entry.
      const beforeTabs = useAppStore.getState().unifiedTabsByWorktree
      const afterTabs = { [WS_KEY]: [] }
      discardClosedTabViewStateHandoffs(beforeTabs, afterTabs)
      expect(peekTabViewStateHandoff(WS, 'tab-bg', contentKey)).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('r2 I: preserves cached original activeSide/hunkAnchor for background Diff tabs and adjusts restored line on async diff shift', async () => {
    const diffFile = makeDiffFile('f-diff-i', '/ws/diff-i.ts')
    const diffTab = makeTab('tab-diff-i', 'f-diff-i', 'g1', 'diff')
    useAppStore.setState({
      openFiles: [diffFile],
      unifiedTabsByWorktree: { [WS_KEY]: [diffTab] }
    })
    const modelKey = `${diffFile.id}::${diffTab.id}`
    const srcOrigModel = { getLineCount: () => 200, getLineMaxColumn: () => 80 }
    const srcModModel = { getLineCount: () => 220, getLineMaxColumn: () => 80 }
    const srcDiffEditor = {
      getModel: () => ({ original: srcOrigModel, modified: srcModModel }),
      saveViewState: () => ({
        original: {
          cursorState: [
            {
              inSelectionMode: false,
              selectionStart: { lineNumber: 80, column: 1 },
              position: { lineNumber: 80, column: 1 }
            }
          ],
          viewState: {
            scrollLeft: 0,
            firstPosition: { lineNumber: 75, column: 1 },
            firstPositionDeltaTop: 0
          },
          contributionsState: {}
        },
        modified: {
          cursorState: [
            {
              inSelectionMode: false,
              selectionStart: { lineNumber: 92, column: 1 },
              position: { lineNumber: 92, column: 1 }
            }
          ],
          viewState: {
            scrollLeft: 0,
            firstPosition: { lineNumber: 90, column: 1 },
            firstPositionDeltaTop: 0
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
        { originalStartLineNumber: 10, modifiedStartLineNumber: 10 },
        { originalStartLineNumber: 78, modifiedStartLineNumber: 92 }
      ]
    }
    // Unmount snapshots cached state before background group move.
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the source supplies the paired models, saved state and pane getters used for the snapshot.
    snapshotDiffViewState(srcDiffEditor as never, modelKey, diffFile.id, diffTab.id)
    const captured = captureTabViewStateSnapshots(
      useAppStore.getState(),
      { tabIds: [diffTab.id] },
      [WS]
    )
    expect(captured).toHaveLength(1)
    const capturedDiff = captured[0]!.anchor
    expect(capturedDiff?.kind).toBe('diff')
    if (capturedDiff?.kind === 'diff') {
      expect(capturedDiff.activeSide).toBe('original')
      expect(capturedDiff.hunkAnchor).toEqual({
        hunkIndex: 1,
        originalStartLine: 78,
        modifiedStartLine: 92
      })
    }

    // Target receives handoff, async diff computes with +20 lines inserted above hunk 1 on modified side!
    receiveTabViewStateHandoff({
      v: 1,
      transferId: 'tx-diff-i',
      seq: 50,
      fromDoc: '1:0',
      toDoc: '2:0',
      workspaces: [WS],
      entries: [{ ...captured[0]!, handoffSeq: 50 }]
    })
    const rafCallbacks = new Map<number, FrameRequestCallback>()
    let nextRafId = 1
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextRafId++
      rafCallbacks.set(id, cb)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafCallbacks.delete(id)
    })
    const flushRafs = (): void => {
      for (const [id, cb] of Array.from(rafCallbacks)) {
        rafCallbacks.delete(id)
        cb(16)
      }
    }
    try {
      type RestoredDiffShape = {
        original?: { viewState: { firstPosition: { lineNumber: number } } } | null
        modified?: { viewState: { firstPosition: { lineNumber: number } } } | null
      }
      const restoredStates: RestoredDiffShape[] = []
      const updateDiffListeners: (() => void)[] = []
      const modContentSizeListeners = new Set<(event: { contentHeightChanged: boolean }) => void>()
      let modScrollTop = 0
      let currentLineChanges:
        | { originalStartLineNumber: number; modifiedStartLineNumber: number }[]
        | null = null
      const targetOrigFocus = vi.fn()
      const canFocusSpy = vi.fn(() => false)
      const origEditor = {
        focus: targetOrigFocus,
        hasTextFocus: () => false,
        onDidFocusEditorText: () => ({ dispose: () => {} }),
        onDidContentSizeChange: () => ({ dispose: () => {} }),
        onDidChangeModel: () => ({ dispose: () => {} })
      }
      const modEditor = {
        focus: vi.fn(),
        hasTextFocus: () => false,
        onDidFocusEditorText: () => ({ dispose: () => {} }),
        getTopForPosition: (lineNumber: number) => lineNumber * 20,
        getScrollHeight: () => 5000,
        getLayoutInfo: () => ({ height: 400 }),
        getScrollTop: () => modScrollTop,
        onDidContentSizeChange: (cb: (event: { contentHeightChanged: boolean }) => void) => {
          modContentSizeListeners.add(cb)
          return {
            dispose: () => {
              modContentSizeListeners.delete(cb)
            }
          }
        },
        onDidChangeModel: () => ({ dispose: () => {} }),
        onDidChangeCursorPosition: () => ({ dispose: () => {} })
      }
      const targetDiffEditor = {
        getModel: () => ({
          original: { getLineCount: () => 200, getLineMaxColumn: () => 80 },
          modified: { getLineCount: () => 250, getLineMaxColumn: () => 80 }
        }),
        getContainerDomNode: () => document.createElement('div'),
        getOriginalEditor: () => origEditor,
        getModifiedEditor: () => modEditor,
        getLineChanges: () => currentLineChanges,
        onDidUpdateDiff: (cb: () => void) => {
          updateDiffListeners.push(cb)
          return { dispose: () => {} }
        },
        restoreViewState: vi.fn((vs: RestoredDiffShape) => {
          restoredStates.push(vs)
          if (vs.modified) {
            modScrollTop = vs.modified.viewState.firstPosition.lineNumber * 20
          }
        }),
        onDidDispose: () => ({ dispose: () => {} })
      }
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the target implements both panes, delayed line changes and the restore and lifecycle methods used during settling.
      const target = targetDiffEditor as never
      const disp = installDiffViewerViewStateHandoff({
        diffEditor: target,
        editable: false,
        modelKey,
        modelOwnerKey: diffFile.id,
        viewStateId: diffTab.id,
        canFocus: canFocusSpy,
        restoreSettling: (vs, onInitialRestore, onUserCancelled) =>
          restoreDiffViewStateWhileLayoutSettles(target, vs, onInitialRestore, onUserCancelled),
        fallbackRestore: () => null
      })
      // Initial mount applies unadjusted line 90 and schedules a settling frame before async diff completes.
      expect(restoredStates.at(-1)?.modified?.viewState.firstPosition.lineNumber).toBe(90)
      expect(rafCallbacks.size).toBe(1)
      // Async diff completes before the first rAF: hunk 1 shifts +20 lines on modified side (90 -> 110).
      currentLineChanges = [
        { originalStartLineNumber: 10, modifiedStartLineNumber: 10 },
        { originalStartLineNumber: 78, modifiedStartLineNumber: 112 }
      ]
      expect(updateDiffListeners).toHaveLength(1)
      for (const listener of updateDiffListeners) {
        listener()
      }
      // Flushing pending rAFs must keep adjusted line 110 instead of reverting to stale line 90.
      flushRafs()
      // Subsequent height-change drift during the settle window must also restore line 110, not 90.
      modScrollTop = 0
      for (const listener of modContentSizeListeners) {
        listener({ contentHeightChanged: true })
      }
      await Promise.resolve()
      expect(
        restoredStates.map((state) => state.modified?.viewState.firstPosition.lineNumber)
      ).toEqual([90, 110, 110, 110])
      const lastRestored = restoredStates.at(-1)
      expect(lastRestored?.original?.viewState.firstPosition.lineNumber).toBe(75)
      expect(lastRestored?.modified?.viewState.firstPosition.lineNumber).toBe(110)
      // Never steals focus when canFocus() is false, and takeover never runs focus check a second time.
      expect(targetOrigFocus).not.toHaveBeenCalled()
      expect(canFocusSpy).toHaveBeenCalledTimes(1)
      disp?.dispose()

      // User wheel input BEFORE onDidUpdateDiff fires cancels both settling frames and late diff restore.
      receiveTabViewStateHandoff({
        v: 1,
        transferId: 'tx-diff-i-cancel',
        seq: 51,
        fromDoc: '1:0',
        toDoc: '2:0',
        workspaces: [WS],
        entries: [{ ...captured[0]!, handoffSeq: 51 }]
      })
      const cancelContainer = document.createElement('div')
      const cancelUpdateListeners: (() => void)[] = []
      const cancelRestoreSpy = vi.fn()
      const cancelDiffEditor = {
        ...targetDiffEditor,
        getContainerDomNode: () => cancelContainer,
        getLineChanges: () => null,
        onDidUpdateDiff: (cb: () => void) => {
          cancelUpdateListeners.push(cb)
          return { dispose: () => {} }
        },
        restoreViewState: cancelRestoreSpy
      }
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: this variant keeps the settling fixture methods and substitutes a cancellable input target and listener.
      const cancelTarget = cancelDiffEditor as never
      const dispCancel = installDiffViewerViewStateHandoff({
        diffEditor: cancelTarget,
        editable: false,
        modelKey,
        modelOwnerKey: diffFile.id,
        viewStateId: diffTab.id,
        canFocus: () => false,
        restoreSettling: (vs, onInitialRestore, onUserCancelled) =>
          restoreDiffViewStateWhileLayoutSettles(
            cancelTarget,
            vs,
            onInitialRestore,
            onUserCancelled
          ),
        fallbackRestore: () => null
      })
      expect(cancelUpdateListeners).toHaveLength(1)
      expect(cancelRestoreSpy).toHaveBeenCalledTimes(1)
      cancelRestoreSpy.mockClear()
      cancelContainer.dispatchEvent(new Event('wheel'))
      for (const listener of cancelUpdateListeners) {
        listener()
      }
      flushRafs()
      expect(cancelRestoreSpy).not.toHaveBeenCalled()
      dispCancel?.dispose()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
