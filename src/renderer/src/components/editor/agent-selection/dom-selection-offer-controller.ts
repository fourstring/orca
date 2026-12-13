import { addViewportSizeChangeListener } from '@/lib/window-activity/viewport-size-change-listener'
import {
  clearFloatingSelectionOffer,
  setFloatingSelectionOffer,
  type FloatingInlineChatOffer
} from './editor-selection-agent-menu-state'
import {
  DOUBLE_CLICK_SETTLE_MS,
  installAncestorScrollDismissListener,
  matchSelectionAgentShortcut,
  openMenuForCapturedSelection,
  resolveEnclosingDialogContainer,
  type CapturedEditorSelection
} from './editor-surface-selection-readers'

let nextDomSelectionOwnerSequence = 0

export function createDomSelectionOfferController(args: {
  surface: 'markdown-preview' | 'rich-markdown'
  root: HTMLElement
  readCurrent: (point: { x: number; y: number } | null) => CapturedEditorSelection | null
  readInlineChatOffer?: (point: { x: number; y: number } | null) => FloatingInlineChatOffer | null
  getWorktreeId: () => string | null
}) {
  nextDomSelectionOwnerSequence += 1
  const ownerId = `${args.surface}:${nextDomSelectionOwnerSequence}`
  let selectionChanged = false
  let pointerDownInRoot = false
  let timer: number | null = null

  const dismiss = (): void => {
    if (timer !== null) {
      window.clearTimeout(timer)
      timer = null
    }
    clearFloatingSelectionOffer(ownerId)
  }

  const offer = (point: { x: number; y: number } | null, delay = 0): void => {
    if (!selectionChanged || pointerDownInRoot) {
      return
    }
    selectionChanged = false
    if (timer !== null) {
      window.clearTimeout(timer)
    }
    timer = window.setTimeout(() => {
      timer = null
      const captured = args.readCurrent(point)
      if (!captured) {
        clearFloatingSelectionOffer(ownerId)
        return
      }
      setFloatingSelectionOffer({
        ownerId,
        rect: captured.rect,
        preferredSide: captured.preferredSide,
        contextElement: args.root,
        portalContainer: resolveEnclosingDialogContainer(args.root),
        selection: captured.payload,
        sourceWorktreeId: args.getWorktreeId(),
        inlineChat: args.readInlineChatOffer?.(point) ?? null
      })
    }, delay)
  }

  return {
    ownerId,
    dismiss,
    offer,
    markSelectionChanged: (changed: boolean) => {
      selectionChanged = changed
    },
    onPointerDown: () => {
      pointerDownInRoot = true
      dismiss()
    },
    onWindowMouseUp: (event: MouseEvent) => {
      const wasInRoot = pointerDownInRoot
      pointerDownInRoot = false
      if (wasInRoot && event.button === 0) {
        offer(
          { x: event.clientX, y: event.clientY },
          event.detail === 2 ? DOUBLE_CLICK_SETTLE_MS : 0
        )
      }
    },
    onKeyUp: () => offer(null)
  }
}

export function dispatchDomSelectionAgentShortcut(args: {
  readonly event: KeyboardEvent
  readonly root: HTMLElement
  readonly worktreeId: string | null
  readonly readCurrent: () => CapturedEditorSelection | null
  readonly dismiss: () => void
}): void {
  const mode = matchSelectionAgentShortcut(args.event)
  const captured = mode && !args.event.repeat ? args.readCurrent() : null
  if (!mode || !captured) {
    return
  }
  args.dismiss()
  openMenuForCapturedSelection(
    captured,
    mode,
    args.worktreeId,
    resolveEnclosingDialogContainer(args.root)
  )
  args.event.preventDefault()
  args.event.stopPropagation()
}

export function attachDomOfferEventListeners(
  root: HTMLElement,
  ctl: ReturnType<typeof createDomSelectionOfferController>,
  onKeyDown: (event: KeyboardEvent) => void
): () => void {
  root.addEventListener('pointerdown', ctl.onPointerDown, true)
  root.addEventListener('keyup', ctl.onKeyUp, true)
  root.addEventListener('keydown', onKeyDown, true)
  root.addEventListener('scroll', ctl.dismiss, true)
  window.addEventListener('mouseup', ctl.onWindowMouseUp)
  window.addEventListener('blur', ctl.dismiss)
  const removeAncestorScrollListener = installAncestorScrollDismissListener(root, ctl.dismiss)
  const removeResizeListener = addViewportSizeChangeListener(ctl.dismiss)
  return () => {
    root.removeEventListener('pointerdown', ctl.onPointerDown, true)
    root.removeEventListener('keyup', ctl.onKeyUp, true)
    root.removeEventListener('keydown', onKeyDown, true)
    root.removeEventListener('scroll', ctl.dismiss, true)
    window.removeEventListener('mouseup', ctl.onWindowMouseUp)
    window.removeEventListener('blur', ctl.dismiss)
    removeAncestorScrollListener()
    removeResizeListener()
  }
}
