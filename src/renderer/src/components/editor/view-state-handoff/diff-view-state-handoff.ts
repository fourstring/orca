import type { IDisposable, editor } from 'monaco-editor'
import { useAppStore } from '@/store/index'
import { firstOpenFileById } from '@/store/slices/editor/tabs/workspace-editor-files'
import { diffViewStateCache, setWithLRU } from '../model-lifetime/retention/editor-view-state-cache'
import {
  diffViewAnchorMetaCache,
  lastActiveSideByEditor,
  resolveDiffHunkAdjustedViewState
} from './diff-view-state-hunk-anchor'
import { registerLiveEditorView } from './live-editor-view-registry'
import {
  buildMonacoDiffViewStateFromAnchor,
  extractDiffViewAnchorFromEditor
} from './monaco-anchor-codec'
import { resolveViewHandoffIdentity } from './monaco-view-state-handoff'
import {
  consumeTabViewStateHandoff,
  discardTabViewStateHandoff,
  hasPendingOrAppliedViewStateHandoff,
  peekTabViewStateHandoff,
  subscribeTabViewStateHandoff,
  type ReadyTabViewStateHandoff
} from './tab-view-state-handoff-store'

export {
  diffViewAnchorMetaCache,
  resolveDiffHunkAdjustedViewState,
  snapshotDiffViewAnchorMeta
} from './diff-view-state-hunk-anchor'

const INPUT_EVENTS = ['pointerdown', 'wheel', 'keydown'] as const

function matchesDiffSurface(slot: ReadyTabViewStateHandoff): boolean {
  if (slot.entry.anchor) {
    return slot.entry.anchor.kind === 'diff'
  }
  const { mode } = slot.entry
  return mode === undefined || mode === 'diff' || mode === 'changes'
}

export function hasDiffViewStateHandoffGuard(
  modelOwnerKey: string | undefined,
  viewStateId: string | undefined
): boolean {
  const identity = resolveViewHandoffIdentity(modelOwnerKey, viewStateId)
  return identity ? hasPendingOrAppliedViewStateHandoff(identity.display, identity.tabId) : false
}

export function subscribeDiffViewStateHandoffGuard(
  modelOwnerKey: string | undefined,
  viewStateId: string | undefined,
  listener: () => void
): () => void {
  const identity = resolveViewHandoffIdentity(modelOwnerKey, viewStateId)
  return identity
    ? subscribeTabViewStateHandoff(identity.display, identity.tabId, listener)
    : () => {}
}

export function discardDiffViewStateHandoff(
  modelOwnerKey: string | undefined,
  viewStateId: string | undefined
): void {
  const identity = resolveViewHandoffIdentity(modelOwnerKey, viewStateId)
  if (identity) {
    discardTabViewStateHandoff(identity.display, identity.tabId)
  }
}

export function installDiffViewerViewStateHandoff(params: {
  readonly diffEditor: editor.IStandaloneDiffEditor
  readonly editable: boolean
  readonly modelKey: string
  readonly modelOwnerKey: string | undefined
  readonly viewStateId: string | undefined
  readonly canFocus: () => boolean
  readonly restoreSettling: (
    viewState: editor.IDiffEditorViewState,
    onInitialRestore?: () => void,
    onUserCancelled?: () => void
  ) => IDisposable
  readonly fallbackRestore: () => IDisposable | null
}): IDisposable | null {
  const {
    diffEditor,
    editable,
    modelKey,
    modelOwnerKey,
    viewStateId,
    canFocus,
    restoreSettling,
    fallbackRestore
  } = params
  const identity = resolveViewHandoffIdentity(modelOwnerKey, viewStateId)
  if (!identity || !modelOwnerKey) {
    return fallbackRestore()
  }
  const { display, tabId, contentKey } = identity
  const file = firstOpenFileById(useAppStore.getState().openFiles, modelOwnerKey)
  const isChanges = file?.mode === 'edit'
  const origEditor = diffEditor.getOriginalEditor()
  const modEditor = diffEditor.getModifiedEditor()
  if (origEditor.hasTextFocus?.()) {
    lastActiveSideByEditor.set(diffEditor, 'original')
  }
  const origFocusSub = origEditor.onDidFocusEditorText?.(() => {
    lastActiveSideByEditor.set(diffEditor, 'original')
  })
  const modFocusSub = modEditor.onDidFocusEditorText?.(() => {
    lastActiveSideByEditor.set(diffEditor, 'modified')
  })

  const unregisterLive = registerLiveEditorView(modelOwnerKey, tabId, () => {
    const diff = extractDiffViewAnchorFromEditor(diffEditor, lastActiveSideByEditor.get(diffEditor))
    if (!diff) {
      return null
    }
    return {
      kind: isChanges ? 'changes' : 'diff',
      mode: isChanges ? 'changes' : 'diff',
      anchor: diff
    }
  })

  let disposed = false
  let userInteracted = false
  let handoffApplied = false
  let fallbackApplied = false
  let activeRestore: IDisposable | null = null
  let diffUpdateSub: IDisposable | null = null
  let unsubHandoff: (() => void) | null = null
  const container =
    typeof diffEditor.getContainerDomNode === 'function' ? diffEditor.getContainerDomNode() : null

  const stopWatching = (): void => {
    unsubHandoff?.()
    unsubHandoff = null
    diffUpdateSub?.dispose()
    diffUpdateSub = null
    if (container) {
      for (const type of INPUT_EVENTS) {
        container.removeEventListener(type, onUserInput, { capture: true })
      }
    }
  }
  const onUserInput = (): void => {
    userInteracted = true
    stopWatching()
    activeRestore?.dispose()
    activeRestore = null
    if (!handoffApplied) {
      discardTabViewStateHandoff(display, tabId)
    }
  }
  if (container) {
    for (const type of INPUT_EVENTS) {
      container.addEventListener(type, onUserInput, { capture: true, passive: true })
    }
  }

  const applyHandoff = (slot: ReadyTabViewStateHandoff): boolean => {
    const diff = slot.entry.anchor?.kind === 'diff' ? slot.entry.anchor : null
    const models = diffEditor.getModel()
    if (!diff || !models || disposed || userInteracted || handoffApplied) {
      return false
    }
    const viewState = buildMonacoDiffViewStateFromAnchor(diff, models.original, models.modified)
    if (!viewState) {
      return false
    }
    handoffApplied = true
    lastActiveSideByEditor.set(diffEditor, diff.activeSide)
    const initialChanges =
      typeof diffEditor.getLineChanges === 'function' ? diffEditor.getLineChanges() : null
    const initialViewState =
      resolveDiffHunkAdjustedViewState({
        anchor: diff,
        lineChanges: initialChanges,
        originalModel: models.original,
        modifiedModel: models.modified
      }) ?? viewState
    const owner = viewStateId ? { fileId: modelOwnerKey, tabId: viewStateId } : undefined
    setWithLRU(diffViewStateCache, modelKey, initialViewState, undefined, owner)
    setWithLRU(
      diffViewAnchorMetaCache,
      modelKey,
      { activeSide: diff.activeSide, ...(diff.hunkAnchor ? { hunkAnchor: diff.hunkAnchor } : {}) },
      undefined,
      owner
    )
    const focusTarget = (): void => {
      if (!canFocus()) {
        return
      }
      if (diff.activeSide === 'original') {
        origEditor.focus()
      } else {
        ;(editable ? modEditor : diffEditor).focus()
      }
    }
    let takingOver = false
    const onRestoreCancelled = (): void => {
      if (!takingOver) {
        userInteracted = true
        stopWatching()
      }
    }
    const startSettling = (
      stateToRestore: editor.IDiffEditorViewState,
      onInitialRestore?: () => void
    ): void => {
      takingOver = true
      try {
        activeRestore?.dispose()
        activeRestore = null
        activeRestore = restoreSettling(stateToRestore, onInitialRestore, onRestoreCancelled)
      } finally {
        takingOver = false
      }
    }
    startSettling(initialViewState, focusTarget)
    // Take over settling with hunk-adjusted state once async diff completes, without refocusing.
    if (typeof diffEditor.onDidUpdateDiff === 'function') {
      let reapplied = false
      diffUpdateSub = diffEditor.onDidUpdateDiff(() => {
        const currentModels = diffEditor.getModel()
        if (reapplied || disposed || userInteracted || !currentModels) {
          diffUpdateSub?.dispose()
          diffUpdateSub = null
          return
        }
        const changes =
          typeof diffEditor.getLineChanges === 'function' ? diffEditor.getLineChanges() : null
        const adjusted = resolveDiffHunkAdjustedViewState({
          anchor: diff,
          lineChanges: changes,
          originalModel: currentModels.original,
          modifiedModel: currentModels.modified
        })
        const nextViewState = adjusted ?? initialViewState
        reapplied = true
        setWithLRU(diffViewStateCache, modelKey, nextViewState, undefined, owner)
        startSettling(nextViewState)
        diffUpdateSub?.dispose()
        diffUpdateSub = null
      })
    }
    consumeTabViewStateHandoff(display, tabId, slot.transferId, slot.seq)
    unsubHandoff?.()
    unsubHandoff = null
    return true
  }

  const tryResolve = (allowFallback: boolean): void => {
    if (disposed || userInteracted || handoffApplied) {
      return
    }
    const slot = peekTabViewStateHandoff(display, tabId, contentKey)
    if (slot && slot !== 'querying') {
      if (!matchesDiffSurface(slot)) {
        return
      }
      if (!slot.entry.anchor) {
        consumeTabViewStateHandoff(display, tabId, slot.transferId, slot.seq)
        if (allowFallback && !fallbackApplied) {
          fallbackApplied = true
          activeRestore = fallbackRestore()
        }
        return
      }
      applyHandoff(slot)
      return
    }
    if (slot === 'querying') {
      return
    }
    if (allowFallback && !fallbackApplied) {
      fallbackApplied = true
      activeRestore = fallbackRestore()
    }
  }

  unsubHandoff = subscribeTabViewStateHandoff(display, tabId, () => tryResolve(true))
  if (typeof diffEditor.onDidDispose === 'function') {
    diffEditor.onDidDispose(() => {
      disposed = true
      origFocusSub?.dispose()
      modFocusSub?.dispose()
      unregisterLive()
      stopWatching()
      activeRestore?.dispose()
      activeRestore = null
    })
  }
  tryResolve(true)

  return {
    dispose: () => {
      origFocusSub?.dispose()
      modFocusSub?.dispose()
      stopWatching()
      activeRestore?.dispose()
      activeRestore = null
    }
  }
}
