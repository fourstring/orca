import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'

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
  readonly sourceWorktreeId: string | null
  readonly returnFocus: HTMLElement | null
  readonly inlineChat: FloatingInlineChatOffer
}

export type EditorSelectionAgentOverlayState = {
  readonly offer: FloatingSelectionOffer | null
}

let overlayState: EditorSelectionAgentOverlayState = { offer: null }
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
    'id' | 'returnFocus' | 'preferredSide' | 'contextElement' | 'portalContainer'
  > & {
    preferredSide?: 'top' | 'bottom'
    contextElement?: Element | null
    portalContainer?: HTMLElement | null
    returnFocus?: HTMLElement | null
  }
): void {
  ensureHostVisible()
  overlayState = {
    offer: {
      ...offer,
      id: nextSequenceId++,
      preferredSide: offer.preferredSide ?? 'bottom',
      contextElement: offer.contextElement ?? null,
      portalContainer: offer.portalContainer ?? null,
      returnFocus: offer.returnFocus ?? captureActiveFocusElement()
    }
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
  overlayState = { offer: null }
  emitChange()
}

export function resetEditorSelectionAgentOverlayState(): void {
  if (overlayState.offer === null) {
    return
  }
  overlayState = { offer: null }
  emitChange()
}
