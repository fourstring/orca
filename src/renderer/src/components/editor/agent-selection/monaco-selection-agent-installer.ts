import type { editor as monacoEditor } from 'monaco-editor'
import { translate } from '@/i18n/i18n'
import { addViewportSizeChangeListener } from '@/lib/window-activity/viewport-size-change-listener'
import type { CrossWindowSelectionDeliveryMode } from '../../../../../shared/multi-window/global-agent-directory-types'
import './editor-selection-agent-portal-host'
import {
  clearFloatingSelectionOffer,
  setFloatingSelectionOffer
} from './editor-selection-agent-menu-state'
import {
  DOUBLE_CLICK_SETTLE_MS,
  installAncestorScrollDismissListener,
  matchOpenInlineChatShortcut,
  matchSelectionAgentShortcut,
  openMenuForCapturedSelection,
  readMonacoEditorSelection,
  resolveEnclosingDialogContainer,
  type CapturedEditorSelection,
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

  const readCurrent = (): {
    captured: CapturedEditorSelection
    worktreeId: string | null
    meta: MonacoSelectionMeta
  } | null => {
    const meta = getMeta()
    const captured = readMonacoEditorSelection(editorInstance, meta)
    return captured ? { captured, worktreeId: meta.worktreeId ?? null, meta } : null
  }

  const inlineChatBinding = installMonacoInlineChatActionBinding({
    editor: editorInstance,
    getMeta,
    dismissOffer
  })

  const triggerMode = (mode: CrossWindowSelectionDeliveryMode): boolean => {
    const current = readCurrent()
    if (!current) {
      return false
    }
    dismissOffer()
    openMenuForCapturedSelection(
      current.captured,
      mode,
      current.worktreeId,
      resolveEnclosingDialogContainer(domNode)
    )
    return true
  }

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
      const current = readCurrent()
      if (!current) {
        clearFloatingSelectionOffer(ownerId)
        return
      }
      setFloatingSelectionOffer({
        ownerId,
        rect: current.captured.rect,
        preferredSide: current.captured.preferredSide,
        contextElement: domNode,
        portalContainer: resolveEnclosingDialogContainer(domNode),
        selection: current.captured.payload,
        sourceWorktreeId: current.worktreeId,
        inlineChat: inlineChatBinding.buildOffer(current.meta)
      })
    }, delayMs)
  }

  const standaloneActions = [
    editorInstance.addAction({
      id: 'orca.agentSelection.addToChat',
      label: translate('components.native-chat.addSelectionToChat', 'Add to chat'),
      precondition: 'editorHasSelection',
      contextMenuGroupId: '9_cutcopypaste',
      contextMenuOrder: 5,
      run: () => {
        triggerMode('add-to-chat')
      }
    }),
    editorInstance.addAction({
      id: 'orca.agentSelection.sendToAgent',
      label: translate('editor.agentSelection.sendToAgent', 'Send to agent'),
      precondition: 'editorHasSelection',
      contextMenuGroupId: '9_cutcopypaste',
      contextMenuOrder: 6,
      run: () => {
        triggerMode('send')
      }
    })
  ]

  const selectionSub = editorInstance.onDidChangeCursorSelection((event) => {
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
  const contentSub = editorInstance.onDidChangeModelContent(() => {
    dismissOffer()
    if (!editorInstance.getSelection()?.isEmpty()) {
      inlineChatBinding.syncAvailability()
    }
  })
  const modelSub = editorInstance.onDidChangeModel(() => {
    dismissOffer()
    inlineChatBinding.syncAvailability()
  })
  const scrollSub = editorInstance.onDidScrollChange(() => {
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
  const blurSub = editorInstance.onDidBlurEditorText(dismissOffer)

  const onKeyDown = (event: KeyboardEvent): void => {
    if (
      matchOpenInlineChatShortcut(event) &&
      canDispatchMonacoInlineChatShortcut(editorInstance, domNode, event) &&
      inlineChatBinding.trigger()
    ) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    if (!editorInstance.hasTextFocus()) {
      return
    }
    const mode = matchSelectionAgentShortcut(event)
    if (!mode || event.repeat || !triggerMode(mode)) {
      return
    }
    event.preventDefault()
    event.stopPropagation()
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
    selectionSub.dispose()
    contentSub.dispose()
    modelSub.dispose()
    scrollSub.dispose()
    blurSub.dispose()
    disposeSub.dispose()
    for (const action of standaloneActions) {
      action.dispose()
    }
    domNode.removeEventListener('keydown', onKeyDown, true)
    domNode.removeEventListener('pointerdown', onPointerDown, true)
    domNode.removeEventListener('keyup', onKeyUp, true)
    window.removeEventListener('mouseup', onWindowMouseUp)
    window.removeEventListener('blur', dismissOffer)
    removeAncestorScrollListener()
    removeResizeListener()
  }
  const disposeSub = editorInstance.onDidDispose(dispose)
  onHandle?.({
    dismissOffer,
    syncInlineChatAvailability: inlineChatBinding.syncAvailability,
    dispose
  })
  return dispose
}
