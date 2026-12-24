import type { editor } from 'monaco-editor'
import type { WorkspaceIdentity } from '../../../../../shared/window-ownership/window-claim-types'
import { useAppStore } from '@/store/index'
import { firstOpenFileById } from '@/store/slices/editor/tabs/workspace-editor-files'
import {
  editorSelectionCache,
  editorViewStateCache,
  scrollTopCache,
  setWithLRU
} from '../model-lifetime/retention/editor-view-state-cache'
import { registerLiveEditorView } from './live-editor-view-registry'
import {
  buildMonacoCodeViewStateFromAnchor,
  extractCodeViewAnchorFromEditor
} from './monaco-anchor-codec'
import {
  buildTabViewContentKey,
  resolveTabDisplayForFile,
  resolveViewerLanguageForHandoff
} from './tab-view-state-content-key'
import {
  consumeTabViewStateHandoff,
  discardTabViewStateHandoff,
  peekTabViewStateHandoff,
  subscribeTabViewStateHandoff,
  type ReadyTabViewStateHandoff
} from './tab-view-state-handoff-store'

const INPUT_EVENTS = ['keydown', 'pointerdown', 'wheel'] as const

export type ResolvedViewHandoffIdentity = {
  readonly display: WorkspaceIdentity
  readonly tabId: string
  readonly contentKey: string | null
  readonly isMarkdown: boolean
}

export function resolveViewHandoffIdentity(
  fileId: string | undefined,
  viewStateId: string | undefined
): ResolvedViewHandoffIdentity | null {
  if (!fileId) {
    return null
  }
  const state = useAppStore.getState()
  const file = firstOpenFileById(state.openFiles, fileId)
  if (!file) {
    return null
  }
  const tabId = viewStateId ?? file.id
  const display = resolveTabDisplayForFile(state, file, tabId)
  const contentKey = buildTabViewContentKey(file)
  return {
    display,
    tabId,
    contentKey,
    isMarkdown: resolveViewerLanguageForHandoff(file) === 'markdown'
  }
}

export function discardMonacoViewStateHandoffOnReveal(
  fileId: string | undefined,
  viewStateId: string | undefined
): void {
  const identity = resolveViewHandoffIdentity(fileId, viewStateId)
  if (identity) {
    discardTabViewStateHandoff(identity.display, identity.tabId)
  }
}

export function registerMonacoLiveViewCapture(params: {
  readonly editorInstance: editor.IStandaloneCodeEditor
  readonly fileId?: string
  readonly viewStateId?: string
  readonly passiveMirror?: boolean
}): () => void {
  const { editorInstance, fileId, viewStateId, passiveMirror } = params
  if (passiveMirror || !fileId) {
    return () => {}
  }
  const identity = resolveViewHandoffIdentity(fileId, viewStateId)
  if (!identity) {
    return () => {}
  }
  const { tabId, isMarkdown } = identity
  return registerLiveEditorView(fileId, tabId, () => {
    const code = extractCodeViewAnchorFromEditor(editorInstance)
    if (!code) {
      return null
    }
    return { kind: 'code', mode: isMarkdown ? 'markdown-source' : 'edit', anchor: code }
  })
}

function matchesMonacoSurface(slot: ReadyTabViewStateHandoff): boolean {
  if (slot.entry.anchor) {
    return slot.entry.anchor.kind === 'code'
  }
  const { mode } = slot.entry
  return mode === undefined || mode === 'edit' || mode === 'markdown-source'
}

function attachInputCancel(
  editorInstance: editor.IStandaloneCodeEditor,
  onCancel: () => void
): () => void {
  const container =
    typeof editorInstance.getContainerDomNode === 'function'
      ? editorInstance.getContainerDomNode()
      : null
  if (container) {
    for (const type of INPUT_EVENTS) {
      container.addEventListener(type, onCancel, { capture: true, passive: true })
    }
  }
  return () => {
    if (container) {
      for (const type of INPUT_EVENTS) {
        container.removeEventListener(type, onCancel, { capture: true })
      }
    }
  }
}

/**
 * Register synchronous live capture and coordinate Monaco view restoration with priority:
 * explicit reveal / user input > newest handoff > local cache > default (restore once).
 */
export function restoreMonacoViewStateWithHandoff(params: {
  readonly editorInstance: editor.IStandaloneCodeEditor
  readonly fileId?: string
  readonly viewStateKey: string
  readonly viewStateId?: string
  readonly passiveMirror?: boolean
  readonly liveCaptureRegistered?: boolean
  readonly canFocus?: () => boolean
  readonly restoreFallback: () => void
}): void {
  const {
    editorInstance,
    fileId,
    viewStateKey,
    viewStateId,
    passiveMirror,
    liveCaptureRegistered,
    canFocus,
    restoreFallback
  } = params
  if (passiveMirror || !fileId) {
    restoreFallback()
    return
  }
  const identity = resolveViewHandoffIdentity(fileId, viewStateId)
  if (!identity) {
    restoreFallback()
    return
  }
  const { display, tabId, contentKey } = identity
  const unregisterLive = liveCaptureRegistered
    ? () => {}
    : registerMonacoLiveViewCapture({ editorInstance, fileId, viewStateId, passiveMirror })

  let disposed = false
  let userInteracted = false
  let handoffApplied = false
  let fallbackApplied = false
  let unsubHandoff: (() => void) | null = null
  let frameId: number | null = null

  const stopWatching = (): void => {
    unsubHandoff?.()
    unsubHandoff = null
    detachInput()
    if (frameId !== null) {
      cancelAnimationFrame(frameId)
      frameId = null
    }
  }

  const onUserInput = (): void => {
    userInteracted = true
    stopWatching()
    if (!handoffApplied) {
      discardTabViewStateHandoff(display, tabId)
    }
  }
  const detachInput = attachInputCancel(editorInstance, onUserInput)

  const applyHandoff = (slot: ReadyTabViewStateHandoff): boolean => {
    const code = slot.entry.anchor?.kind === 'code' ? slot.entry.anchor : null
    const model = editorInstance.getModel()
    if (!code || !model || disposed || userInteracted || handoffApplied) {
      return false
    }
    handoffApplied = true
    const viewState = buildMonacoCodeViewStateFromAnchor(code, model)
    const owner = viewStateId ? { fileId, tabId: viewStateId } : fileId
    const cacheKey = JSON.stringify([viewStateKey, model.uri.toString()])
    const applyOnce = (): void => {
      if (disposed || userInteracted || !editorInstance.getModel()) {
        return
      }
      editorInstance.layout(undefined, true)
      editorInstance.restoreViewState(viewState)
      if (
        code.fallbackScrollTop !== undefined &&
        (code.firstVisibleLine ?? 1) === 1 &&
        (code.firstVisibleDeltaTop ?? 0) === 0 &&
        editorInstance.getScrollTop() === 0 &&
        code.fallbackScrollTop > 0
      ) {
        editorInstance.setScrollTop(code.fallbackScrollTop)
      }
      setWithLRU(editorViewStateCache, cacheKey, viewState, undefined, owner)
      setWithLRU(scrollTopCache, viewStateKey, editorInstance.getScrollTop(), undefined, owner)
      const selections = editorInstance.getSelections()
      if (selections) {
        setWithLRU(editorSelectionCache, viewStateKey, selections, undefined, owner)
      }
    }
    applyOnce()
    if (canFocus?.() !== false) {
      editorInstance.focus()
    }
    consumeTabViewStateHandoff(display, tabId, slot.transferId, slot.seq)
    frameId = requestAnimationFrame(() => {
      frameId = null
      applyOnce()
      stopWatching()
    })
    return true
  }

  const tryResolve = (allowFallback: boolean): void => {
    if (disposed || userInteracted || handoffApplied) {
      return
    }
    const slot = peekTabViewStateHandoff(display, tabId, contentKey)
    if (slot && slot !== 'querying') {
      if (!matchesMonacoSurface(slot)) {
        return
      }
      if (!slot.entry.anchor) {
        consumeTabViewStateHandoff(display, tabId, slot.transferId, slot.seq)
        if (allowFallback && !fallbackApplied) {
          fallbackApplied = true
          restoreFallback()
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
      restoreFallback()
    }
  }

  unsubHandoff = subscribeTabViewStateHandoff(display, tabId, () => {
    tryResolve(true)
  })
  if (typeof editorInstance.onDidDispose === 'function') {
    editorInstance.onDidDispose(() => {
      disposed = true
      unregisterLive()
      stopWatching()
    })
  }
  tryResolve(true)
}
