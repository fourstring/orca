import { isImeOwnedKeyboardEvent } from '@/lib/text-input/ime/ime-composition-keyboard-event'
import type { InlineChatFloatingViewport } from '@/store/slices/inline-chat/inline-chat-floating-geometry'
import type { InlineChatResizeDirection } from './inline-chat-floating-window-layout'

export const INLINE_CHAT_DRAG_HANDLE_SELECTOR = '[data-inline-chat-drag-handle="true"]'

export const INLINE_CHAT_NO_DRAG_SELECTOR = [
  'button',
  'input',
  'textarea',
  'select',
  'a',
  '[role="button"]',
  '[role="menuitem"]',
  '[role="combobox"]',
  '[contenteditable="true"]',
  '[contenteditable=""]',
  '[data-no-drag="true"]',
  '[data-inline-chat-drag-handle="false"]',
  '[data-inline-chat-resize-handle]'
].join(', ')

const INLINE_CHAT_OWNED_OVERLAY_SELECTOR = [
  '[data-inline-chat-nested-overlay="true"][data-state="open"]',
  '[data-radix-popper-content-wrapper] [data-state="open"]:not([data-slot="tooltip-content"]):not([data-focus-behavior="page"])',
  '[role="dialog"][data-state="open"]:not([data-focus-behavior="page"])',
  '[role="alertdialog"][data-state="open"]',
  '[role="menu"][data-state="open"]',
  '[role="listbox"][data-state="open"]:not([data-worktree-sidebar]):not([data-focus-behavior="page"])',
  '[role="listbox"][data-focus-behavior="composer-suggestions"]'
].join(', ')

const INLINE_CHAT_RESIZE_DIRECTION_SET = new Set<string>([
  'n',
  's',
  'e',
  'w',
  'ne',
  'nw',
  'se',
  'sw'
])

export type InlineChatResizeHandleSpec = {
  readonly direction: InlineChatResizeDirection
  readonly className: string
}

export const INLINE_CHAT_RESIZE_HANDLES: readonly InlineChatResizeHandleSpec[] = [
  {
    direction: 'n',
    className: 'absolute top-0 right-[10px] left-[10px] z-20 h-[5px] cursor-ns-resize'
  },
  {
    direction: 's',
    className: 'absolute right-[10px] bottom-0 left-[10px] z-20 h-[5px] cursor-ns-resize'
  },
  {
    direction: 'e',
    className: 'absolute top-[10px] right-0 bottom-[10px] z-20 w-[5px] cursor-ew-resize'
  },
  {
    direction: 'w',
    className: 'absolute top-[10px] bottom-[10px] left-0 z-20 w-[5px] cursor-ew-resize'
  },
  { direction: 'nw', className: 'absolute top-0 left-0 z-30 size-[10px] cursor-nwse-resize' },
  { direction: 'ne', className: 'absolute top-0 right-0 z-30 size-[10px] cursor-nesw-resize' },
  { direction: 'sw', className: 'absolute bottom-0 left-0 z-30 size-[10px] cursor-nesw-resize' },
  { direction: 'se', className: 'absolute right-0 bottom-0 z-30 size-[10px] cursor-nwse-resize' }
] as const

export function isInlineChatResizeDirection(
  value: string | undefined
): value is InlineChatResizeDirection {
  return value !== undefined && INLINE_CHAT_RESIZE_DIRECTION_SET.has(value)
}

export function readInlineChatViewport(view?: Window | null): InlineChatFloatingViewport {
  const resolvedView = view ?? (typeof window !== 'undefined' ? window : null)
  if (!resolvedView) {
    return { width: 1280, height: 800 }
  }
  return {
    width: resolvedView.innerWidth,
    height: resolvedView.innerHeight
  }
}

export function resolveEventTargetElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) {
    return target
  }
  if (target instanceof Node) {
    return target.parentElement
  }
  return null
}

export function isInlineChatWindowDragTarget(
  target: EventTarget | null,
  headerElement: HTMLElement | null,
  windowElement: HTMLElement | null
): boolean {
  const element = resolveEventTargetElement(target)
  if (!element || !windowElement || !windowElement.contains(element)) {
    return false
  }
  const noDrag = element.closest(INLINE_CHAT_NO_DRAG_SELECTOR)
  if (noDrag !== null && windowElement.contains(noDrag)) {
    return false
  }
  const explicitHandle = element.closest(INLINE_CHAT_DRAG_HANDLE_SELECTOR)
  if (explicitHandle !== null && windowElement.contains(explicitHandle)) {
    return true
  }
  if (!headerElement || !headerElement.contains(element)) {
    return false
  }
  return headerElement.querySelector(INLINE_CHAT_DRAG_HANDLE_SELECTOR) === null
}

function isRenderedOpenOverlayElement(element: Element): boolean {
  if (!element.isConnected || element.closest('[aria-hidden="true"], [hidden]') !== null) {
    return false
  }
  const view = element.ownerDocument.defaultView
  if (view) {
    const selfStyle = view.getComputedStyle(element)
    if (
      selfStyle.display === 'none' ||
      selfStyle.visibility === 'hidden' ||
      selfStyle.visibility === 'collapse'
    ) {
      return false
    }
    for (
      let ancestor: Element | null = element.parentElement;
      ancestor !== null;
      ancestor = ancestor.parentElement
    ) {
      if (view.getComputedStyle(ancestor).display === 'none') {
        return false
      }
    }
  }
  if (typeof element.checkVisibility === 'function') {
    return element.checkVisibility({ checkVisibilityCSS: true })
  }
  return element.getClientRects().length > 0
}

function hasOwnedAriaControlledOverlay(windowElement: HTMLElement): boolean {
  const ownerDocument = windowElement.ownerDocument
  for (const controller of windowElement.querySelectorAll('[aria-controls]')) {
    if (controller.getAttribute('aria-expanded') === 'false') {
      continue
    }
    const rawIds = controller.getAttribute('aria-controls')
    if (!rawIds) {
      continue
    }
    for (const controlId of rawIds.split(/\s+/)) {
      if (!controlId) {
        continue
      }
      const controlled = ownerDocument.getElementById(controlId)
      if (!controlled || controlled.contains(windowElement)) {
        continue
      }
      if (
        controlled.matches(INLINE_CHAT_OWNED_OVERLAY_SELECTOR) &&
        isRenderedOpenOverlayElement(controlled)
      ) {
        return true
      }
    }
  }
  return false
}

export function hasOpenInlineChatNestedOverlay(
  windowElement: HTMLElement,
  openOwnedOverlays?: ReadonlySet<HTMLElement>
): boolean {
  if (openOwnedOverlays) {
    for (const overlay of openOwnedOverlays) {
      if (
        !overlay.isConnected ||
        overlay.contains(windowElement) ||
        overlay.dataset.state === 'closed' ||
        overlay.dataset.focusBehavior === 'page'
      ) {
        continue
      }
      if (isRenderedOpenOverlayElement(overlay)) {
        return true
      }
    }
  }

  for (const candidate of windowElement.querySelectorAll(INLINE_CHAT_OWNED_OVERLAY_SELECTOR)) {
    if (isRenderedOpenOverlayElement(candidate)) {
      return true
    }
  }

  return hasOwnedAriaControlledOverlay(windowElement)
}

type InlineChatEscapeEventLike = {
  readonly key: string
  readonly defaultPrevented: boolean
  readonly target: EventTarget | null
  readonly isComposing?: boolean
  readonly keyCode?: number
  readonly nativeEvent?: {
    readonly isComposing?: boolean
    readonly keyCode?: number
  }
}

export function shouldCloseInlineChatOnEscape(
  event: InlineChatEscapeEventLike,
  windowElement: HTMLElement | null,
  openOwnedOverlays?: ReadonlySet<HTMLElement>
): boolean {
  if (
    !windowElement ||
    event.key !== 'Escape' ||
    event.defaultPrevented ||
    isImeOwnedKeyboardEvent(event)
  ) {
    return false
  }

  const targetElement = resolveEventTargetElement(event.target)
  if (!targetElement || !windowElement.contains(targetElement)) {
    return false
  }

  const ownerDocument = windowElement.ownerDocument
  const activeElement = ownerDocument.activeElement
  if (
    activeElement instanceof Element &&
    activeElement !== ownerDocument.body &&
    activeElement !== ownerDocument.documentElement &&
    !windowElement.contains(activeElement)
  ) {
    return false
  }

  return !hasOpenInlineChatNestedOverlay(windowElement, openOwnedOverlays)
}
