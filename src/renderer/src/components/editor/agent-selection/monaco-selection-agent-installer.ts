import type { editor as monacoEditor } from 'monaco-editor'
import { addViewportSizeChangeListener } from '@/lib/window-activity/viewport-size-change-listener'
import './editor-selection-agent-portal-host'
import {
  clearFloatingSelectionOffer,
  setFloatingSelectionOffer
} from './editor-selection-agent-menu-state'
import {
  DOUBLE_CLICK_SETTLE_MS,
  installAncestorScrollDismissListener,
  matchOpenInlineChatShortcut,
  readMonacoSelectionAnchor,
  resolveEnclosingDialogContainer,
  type MonacoSelectionMeta
} from './editor-surface-selection-readers'
import { installMonacoInlineChatActionBinding } from './inline-chat-monaco-action-binding'
import { canDispatchMonacoInlineChatShortcut } from './inline-chat-shortcut-focus'

let nextMonacoOwnerSequence = 1
// Monaco reveals the end of a keyboard selection on the next frame; re-anchor instead of dismissing.
const SELECTION_REVEAL_SCROLL_GRACE_MS = 150

export type MonacoSelectionAgentActionHandle = {
  readonly dismissOffer: () => void
  readonly syncInlineChatAvailability: () => void
  readonly dispose: () => void
}

export function installMonacoEditorSelectionAgentActions(options: {
  editor: monacoEditor.IStandaloneCodeEditor
  getMeta: () => MonacoSelectionMeta
  onHandle?: (handle: MonacoSelectionAgentActionHandle) => void
}): () => void {
  const { editor: editorInstance, getMeta, onHandle } = options
  const ownerId = `monaco:${nextMonacoOwnerSequence++}`
  const domNode = editorInstance.getContainerDomNode()
  let timer: number | null = null
  let selectionChanged = false
  let pointerDownInEditor = false
  let lastSelectionChangeAt = 0

  const clearTimer = (): void => {
    if (timer !== null) {
      window.clearTimeout(timer)
      timer = null
    }
  }
  const dismissOffer = (): void => {
    clearTimer()
    clearFloatingSelectionOffer(ownerId)
  }

  const inlineChatBinding = installMonacoInlineChatActionBinding({
    editor: editorInstance,
    getMeta,
    dismissOffer
  })

  const offerIfSettled = (delayMs = 0): void => {
    if (!selectionChanged || pointerDownInEditor) {
      return
    }
    selectionChanged = false
    clearTimer()
    timer = window.setTimeout(() => {
      timer = null
      if (!editorInstance.hasTextFocus()) {
        clearFloatingSelectionOffer(ownerId)
        return
      }
      const meta = getMeta()
      const inlineChat = inlineChatBinding.buildOffer(meta)
      const anchor = inlineChat ? readMonacoSelectionAnchor(editorInstance) : null
      if (!inlineChat || !anchor) {
        clearFloatingSelectionOffer(ownerId)
        return
      }
      setFloatingSelectionOffer({
        ownerId,
        rect: anchor.rect,
        preferredSide: anchor.preferredSide,
        contextElement: domNode,
        portalContainer: resolveEnclosingDialogContainer(domNode),
        sourceWorktreeId: meta.worktreeId ?? null,
        inlineChat
      })
    }, delayMs)
  }

  const selectionSub = editorInstance.onDidChangeCursorSelection?.((event) => {
    inlineChatBinding.syncAvailability({ touchActivity: event.source !== 'restoreState' })
    if (event.source === 'restoreState') {
      return
    }
    if (event.selection.isEmpty()) {
      selectionChanged = false
      lastSelectionChangeAt = 0
      dismissOffer()
      return
    }
    selectionChanged = true
    lastSelectionChangeAt = performance.now()
  })
  const contentSub = editorInstance.onDidChangeModelContent?.(() => {
    dismissOffer()
    if (!editorInstance.getSelection?.()?.isEmpty()) {
      inlineChatBinding.syncAvailability()
    }
  })
  const modelSub = editorInstance.onDidChangeModel?.(() => {
    dismissOffer()
    inlineChatBinding.syncAvailability()
  })
  const scrollSub = editorInstance.onDidScrollChange?.(() => {
    if (
      !pointerDownInEditor &&
      lastSelectionChangeAt > 0 &&
      performance.now() - lastSelectionChangeAt <= SELECTION_REVEAL_SCROLL_GRACE_MS
    ) {
      selectionChanged = true
      offerIfSettled(0)
      return
    }
    dismissOffer()
  })
  const blurSub = editorInstance.onDidBlurEditorText?.(dismissOffer)

  const onKeyDown = (event: KeyboardEvent): void => {
    if (
      matchOpenInlineChatShortcut(event) &&
      canDispatchMonacoInlineChatShortcut(editorInstance, domNode, event) &&
      inlineChatBinding.trigger()
    ) {
      event.preventDefault()
      event.stopPropagation()
    }
  }
  const onPointerDown = (): void => {
    pointerDownInEditor = true
    dismissOffer()
  }
  const onWindowMouseUp = (event: MouseEvent): void => {
    const wasInEditor = pointerDownInEditor
    pointerDownInEditor = false
    if (wasInEditor && event.button === 0) {
      offerIfSettled(event.detail === 2 ? DOUBLE_CLICK_SETTLE_MS : 0)
    }
  }
  const onKeyUp = (): void => offerIfSettled(0)

  domNode.addEventListener('keydown', onKeyDown, true)
  domNode.addEventListener('pointerdown', onPointerDown, true)
  domNode.addEventListener('keyup', onKeyUp, true)
  window.addEventListener('mouseup', onWindowMouseUp)
  window.addEventListener('blur', dismissOffer)
  const removeAncestorScrollListener = installAncestorScrollDismissListener(domNode, dismissOffer)
  const removeResizeListener = addViewportSizeChangeListener(dismissOffer)

  let disposed = false
  const dispose = (): void => {
    if (disposed) {
      return
    }
    disposed = true
    dismissOffer()
    inlineChatBinding.dispose()
    selectionSub?.dispose()
    contentSub?.dispose()
    modelSub?.dispose()
    scrollSub?.dispose()
    blurSub?.dispose()
    disposeSub?.dispose()
    domNode.removeEventListener('keydown', onKeyDown, true)
    domNode.removeEventListener('pointerdown', onPointerDown, true)
    domNode.removeEventListener('keyup', onKeyUp, true)
    window.removeEventListener('mouseup', onWindowMouseUp)
    window.removeEventListener('blur', dismissOffer)
    removeAncestorScrollListener()
    removeResizeListener()
  }
  const disposeSub = editorInstance.onDidDispose?.(dispose)
  onHandle?.({
    dismissOffer,
    syncInlineChatAvailability: inlineChatBinding.syncAvailability,
    dispose
  })
  return dispose
}
