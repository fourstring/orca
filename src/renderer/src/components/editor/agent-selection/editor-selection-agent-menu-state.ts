import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type {
  CrossWindowSelectionDeliveryMode,
  FormattedEditorSelectionPayload
} from '../../../../../shared/multi-window/global-agent-directory-types'

export type FloatingInlineChatOffer = {
  readonly hostId: ExecutionHostId
  readonly open: () => void
}

export type SelectionAnchorRect = {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
}

export type FloatingSelectionOffer = {
  readonly id: number
  readonly ownerId: string
  readonly rect: SelectionAnchorRect
  readonly preferredSide: 'top' | 'bottom'
  readonly contextElement: Element | null
  readonly portalContainer: HTMLElement | null
  readonly selection: FormattedEditorSelectionPayload
  readonly sourceWorktreeId: string | null
  readonly returnFocus: HTMLElement | null
  readonly inlineChat?: FloatingInlineChatOffer | null
}

export type OpenEditorSelectionAgentMenu = {
  readonly id: number
  readonly x: number
  readonly y: number
  readonly deliveryMode: CrossWindowSelectionDeliveryMode
  readonly portalContainer: HTMLElement | null
  readonly selection: FormattedEditorSelectionPayload
  readonly sourceWorktreeId: string | null
  readonly returnFocus: HTMLElement | null
  cancelled: boolean
}

export type EditorSelectionAgentOverlayState = {
  readonly offer: FloatingSelectionOffer | null
  readonly menu: OpenEditorSelectionAgentMenu | null
}

let overlayState: EditorSelectionAgentOverlayState = { offer: null, menu: null }
let nextSequenceId = 1
let mountedHostCount = 0
let ensurePortalHost: (() => void) | null = null
const listeners = new Set<() => void>()

function emitChange(): void {
  for (const listener of Array.from(listeners)) {
    listener()
  }
}

function captureActiveFocusElement(): HTMLElement | null {
  if (typeof document === 'undefined') {
    return null
  }
  const active = document.activeElement
  return active instanceof HTMLElement && active !== document.body ? active : null
}

function ensureHostVisible(): void {
  if (mountedHostCount === 0) {
    ensurePortalHost?.()
  }
}

export function registerEditorSelectionPortalHostEnsurer(ensurer: () => void): void {
  ensurePortalHost = ensurer
}

export function registerMountedEditorSelectionHost(): () => void {
  mountedHostCount += 1
  emitChange()
  return () => {
    mountedHostCount = Math.max(0, mountedHostCount - 1)
    emitChange()
  }
}

export function getMountedEditorSelectionHostCount(): number {
  return mountedHostCount
}

export function readEditorSelectionAgentOverlayState(): EditorSelectionAgentOverlayState {
  return overlayState
}

export function subscribeEditorSelectionAgentOverlayState(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function setFloatingSelectionOffer(
  offer: Omit<
    FloatingSelectionOffer,
    'id' | 'returnFocus' | 'preferredSide' | 'contextElement' | 'portalContainer' | 'inlineChat'
  > & {
    preferredSide?: 'top' | 'bottom'
    contextElement?: Element | null
    portalContainer?: HTMLElement | null
    returnFocus?: HTMLElement | null
    inlineChat?: FloatingInlineChatOffer | null
  }
): void {
  // Never steal focus or replace an actively open target picker menu.
  if (overlayState.menu !== null) {
    return
  }
  ensureHostVisible()
  overlayState = {
    offer: {
      ...offer,
      id: nextSequenceId++,
      preferredSide: offer.preferredSide ?? 'bottom',
      contextElement: offer.contextElement ?? null,
      portalContainer: offer.portalContainer ?? null,
      returnFocus: offer.returnFocus ?? captureActiveFocusElement(),
      ...(offer.inlineChat !== undefined ? { inlineChat: offer.inlineChat } : {})
    },
    menu: null
  }
  emitChange()
}

export function clearFloatingSelectionOffer(ownerId?: string): void {
  if (overlayState.offer === null) {
    return
  }
  if (ownerId !== undefined && overlayState.offer.ownerId !== ownerId) {
    return
  }
  overlayState = { offer: null, menu: overlayState.menu }
  emitChange()
}

export function openEditorSelectionAgentMenu(args: {
  x: number
  y: number
  deliveryMode: CrossWindowSelectionDeliveryMode
  portalContainer?: HTMLElement | null
  selection: FormattedEditorSelectionPayload
  sourceWorktreeId: string | null
  returnFocus?: HTMLElement | null
}): void {
  ensureHostVisible()
  overlayState = {
    offer: null,
    menu: {
      id: nextSequenceId++,
      x: args.x,
      y: args.y,
      deliveryMode: args.deliveryMode,
      portalContainer: args.portalContainer ?? null,
      selection: args.selection,
      sourceWorktreeId: args.sourceWorktreeId,
      returnFocus: args.returnFocus ?? captureActiveFocusElement(),
      cancelled: false
    }
  }
  emitChange()
}

export function setEditorSelectionAgentMenuMode(mode: CrossWindowSelectionDeliveryMode): void {
  if (overlayState.menu === null || overlayState.menu.deliveryMode === mode) {
    return
  }
  overlayState = {
    offer: overlayState.offer,
    menu: {
      ...overlayState.menu,
      deliveryMode: mode
    }
  }
  emitChange()
}

export function closeEditorSelectionAgentMenu(options?: { cancelled?: boolean }): void {
  if (overlayState.menu === null) {
    return
  }
  if (options?.cancelled) {
    overlayState.menu.cancelled = true
  }
  overlayState = { offer: null, menu: null }
  emitChange()
}

export function resetEditorSelectionAgentOverlayState(): void {
  if (overlayState.offer === null && overlayState.menu === null) {
    return
  }
  overlayState = { offer: null, menu: null }
  emitChange()
}
