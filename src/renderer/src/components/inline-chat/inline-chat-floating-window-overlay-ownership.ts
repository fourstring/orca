import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type * as React from 'react'
import { OverlayActivityOwner } from '@/components/ui/use-overlay-focus-scope'
import {
  registerOverlayFocusOwner,
  subscribeOverlayCloses
} from '@/lib/overlay-interaction/overlay-focus-ownership'
import { resolveEventTargetElement } from './inline-chat-floating-window-interaction'

function pruneOpenOwnedOverlays(overlays: Set<HTMLElement>): void {
  for (const overlay of overlays) {
    if (!overlay.isConnected || overlay.dataset.state === 'closed') {
      overlays.delete(overlay)
    }
  }
}

function isTargetInsideOwnedTree(
  target: EventTarget | null,
  windowElement: HTMLElement,
  openOwnedOverlays: ReadonlySet<HTMLElement>
): boolean {
  const element = resolveEventTargetElement(target)
  if (!element) {
    return false
  }
  if (windowElement.contains(element)) {
    return true
  }
  for (const overlay of openOwnedOverlays) {
    if (overlay.isConnected && overlay.contains(element)) {
      return true
    }
  }
  return false
}

function isLiveEnclosingDialog(dialog: HTMLElement | null): dialog is HTMLElement {
  return dialog !== null && dialog.isConnected && dialog.dataset.state !== 'closed'
}

/** Latch enclosing-Dialog dismissal per session so lagging external open stays unmounted without blocking a new session. */
export function useInlineChatEnclosingDialogLatch(
  open: boolean,
  sessionKey: string,
  onClose: () => void
): {
  readonly isDetachedForSession: boolean
  readonly handleEnclosingDialogClose: (closedSessionKey: string) => void
} {
  const [prevOpen, setPrevOpen] = useState(open)
  const [prevSessionKey, setPrevSessionKey] = useState(sessionKey)
  const [detachedSessionKey, setDetachedSessionKey] = useState<string | null>(null)
  const activeSessionKeyRef = useRef(sessionKey)
  const notifiedCloseSessionKeyRef = useRef<string | null>(null)
  const latestOnCloseRef = useRef(onClose)

  if (open !== prevOpen || sessionKey !== prevSessionKey) {
    setPrevOpen(open)
    setPrevSessionKey(sessionKey)
    if (detachedSessionKey !== null && (!open || detachedSessionKey !== sessionKey)) {
      setDetachedSessionKey(null)
    }
  }

  useLayoutEffect(() => {
    activeSessionKeyRef.current = sessionKey
    latestOnCloseRef.current = onClose
    if (!open || notifiedCloseSessionKeyRef.current !== sessionKey) {
      notifiedCloseSessionKeyRef.current = null
    }
  }, [onClose, open, sessionKey])

  const handleEnclosingDialogClose = useCallback((closedSessionKey: string): void => {
    if (
      closedSessionKey !== activeSessionKeyRef.current ||
      notifiedCloseSessionKeyRef.current === closedSessionKey
    ) {
      return
    }
    notifiedCloseSessionKeyRef.current = closedSessionKey
    setDetachedSessionKey(closedSessionKey)
    latestOnCloseRef.current()
  }, [])

  return {
    isDetachedForSession: detachedSessionKey === sessionKey,
    handleEnclosingDialogClose
  }
}

/** Watch a single session's enclosing Dialog lifecycle and notify once when that owner dismisses. */
export function useInlineChatEnclosingDialogClose(
  enclosingDialog: HTMLElement | null,
  onEnclosingDialogClose: () => void
): void {
  const previousEnclosingDialogRef = useRef<HTMLElement | null>(null)
  const activeEnclosingDialogRef = useRef<HTMLElement | null>(enclosingDialog)
  const onEnclosingDialogCloseRef = useRef(onEnclosingDialogClose)
  const mountedRef = useRef(true)

  useLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useLayoutEffect(() => {
    activeEnclosingDialogRef.current = enclosingDialog
    onEnclosingDialogCloseRef.current = onEnclosingDialogClose
  }, [enclosingDialog, onEnclosingDialogClose])

  useEffect(() => {
    const previousDialog = previousEnclosingDialogRef.current
    previousEnclosingDialogRef.current = enclosingDialog

    // Same-session detach fallback: close if the previous Dialog dismissed without a new live Dialog replacing it.
    if (
      previousDialog &&
      previousDialog !== enclosingDialog &&
      !isLiveEnclosingDialog(previousDialog) &&
      !isLiveEnclosingDialog(enclosingDialog)
    ) {
      if (mountedRef.current) {
        onEnclosingDialogCloseRef.current()
      }
      return undefined
    }
    if (!enclosingDialog) {
      return undefined
    }

    let active = true
    let notified = false
    const notifyEnclosingClose = (): void => {
      if (
        !active ||
        notified ||
        !mountedRef.current ||
        activeEnclosingDialogRef.current !== enclosingDialog
      ) {
        return
      }
      notified = true
      onEnclosingDialogCloseRef.current()
    }

    if (!isLiveEnclosingDialog(enclosingDialog)) {
      notifyEnclosingClose()
      return undefined
    }

    const unsubscribeClose = subscribeOverlayCloses((closed) => {
      if (!closed || (closed !== enclosingDialog && !closed.contains(enclosingDialog))) {
        return
      }
      // React StrictMode simulated unmount dispatches FocusScope close while the live Dialog remains open.
      if (closed.isConnected && closed.dataset.state === 'open') {
        return
      }
      notifyEnclosingClose()
    })

    const ownerView = enclosingDialog.ownerDocument.defaultView ?? window
    let observer: MutationObserver | null = null
    if (typeof ownerView.MutationObserver === 'function') {
      observer = new ownerView.MutationObserver(() => {
        if (!isLiveEnclosingDialog(enclosingDialog)) {
          notifyEnclosingClose()
        }
      })
      observer.observe(enclosingDialog, {
        attributes: true,
        attributeFilter: ['data-state']
      })
    }

    return () => {
      active = false
      unsubscribeClose()
      observer?.disconnect()
    }
  }, [enclosingDialog])
}

/** Share shell-owned overlay tracking and keep the enclosing Dialog Escape shield ordered below owned portals. */
export function useInlineChatOverlayOwnership(
  enclosingDialog: HTMLElement | null,
  windowRef: React.RefObject<HTMLDivElement | null>
): {
  readonly shouldMountEscapeShield: boolean
  readonly handleOverlayActivity: (overlay: HTMLElement, open: boolean) => void
  readonly getOpenOwnedOverlays: () => ReadonlySet<HTMLElement>
} {
  const parentActivityOwner = useContext(OverlayActivityOwner)
  const parentActivityOwnerRef = useRef(parentActivityOwner)
  const enclosingDialogRef = useRef(enclosingDialog)
  const openOwnedOverlaysRef = useRef<Set<HTMLElement>>(new Set())
  const overlayMountOrderRef = useRef<WeakMap<HTMLElement, number>>(new WeakMap())
  const nextOrderRef = useRef(0)
  const shieldMountedRef = useRef(false)
  const shieldOrderRef = useRef(0)
  const [shouldMountEscapeShield, setShouldMountEscapeShield] = useState(false)

  useLayoutEffect(() => {
    parentActivityOwnerRef.current = parentActivityOwner
    enclosingDialogRef.current = enclosingDialog
  }, [enclosingDialog, parentActivityOwner])

  const setShieldMounted = useCallback((next: boolean): void => {
    if (shieldMountedRef.current === next) {
      return
    }
    shieldMountedRef.current = next
    shieldOrderRef.current = next ? ++nextOrderRef.current : 0
    setShouldMountEscapeShield(next)
  }, [])

  const syncShieldState = useCallback(
    (windowElement: HTMLElement, focusTarget?: EventTarget | null): void => {
      if (!enclosingDialogRef.current) {
        setShieldMounted(false)
        return
      }
      const openOverlays = openOwnedOverlaysRef.current
      pruneOpenOwnedOverlays(openOverlays)
      const target =
        focusTarget !== undefined ? focusTarget : windowElement.ownerDocument.activeElement
      if (!isTargetInsideOwnedTree(target, windowElement, openOverlays)) {
        setShieldMounted(false)
        return
      }
      if (shieldMountedRef.current) {
        for (const overlay of openOverlays) {
          const overlayOrder = overlayMountOrderRef.current.get(overlay) ?? Number.POSITIVE_INFINITY
          if (overlayOrder < shieldOrderRef.current) {
            setShieldMounted(false)
            return
          }
        }
        return
      }
      // Arm only when no owned overlay is already open so the shield never sits above an active child layer.
      if (openOverlays.size === 0) {
        setShieldMounted(true)
      }
    },
    [setShieldMounted]
  )

  // Keep identity stable so child useOverlayFocusScope effects do not tear down on renders.
  const handleOverlayActivity = useCallback(
    (overlay: HTMLElement, open: boolean): void => {
      parentActivityOwnerRef.current?.(overlay, open)
      const openOverlays = openOwnedOverlaysRef.current
      if (open) {
        if (!overlayMountOrderRef.current.has(overlay)) {
          overlayMountOrderRef.current.set(overlay, ++nextOrderRef.current)
        }
        openOverlays.add(overlay)
      } else {
        openOverlays.delete(overlay)
        if (!overlay.isConnected) {
          overlayMountOrderRef.current.delete(overlay)
        }
      }
      const windowElement = windowRef.current
      if (windowElement && enclosingDialogRef.current) {
        syncShieldState(windowElement)
      }
    },
    [syncShieldState, windowRef]
  )

  const getOpenOwnedOverlays = useCallback((): ReadonlySet<HTMLElement> => {
    pruneOpenOwnedOverlays(openOwnedOverlaysRef.current)
    return openOwnedOverlaysRef.current
  }, [])

  useEffect(() => {
    const openOverlays = openOwnedOverlaysRef.current
    return () => {
      openOverlays.clear()
      shieldMountedRef.current = false
      shieldOrderRef.current = 0
    }
  }, [])

  useLayoutEffect(() => {
    const windowElement = windowRef.current
    if (!enclosingDialog || !windowElement) {
      setShieldMounted(false)
      return undefined
    }

    const registeredExternalOwner = !enclosingDialog.contains(windowElement)
    if (registeredExternalOwner) {
      registerOverlayFocusOwner(windowElement, () => enclosingDialog)
    }

    const ownerDocument = windowElement.ownerDocument
    const handleFocusIn = (): void => {
      syncShieldState(windowElement)
    }
    const handleFocusOut = (event: FocusEvent): void => {
      syncShieldState(windowElement, event.relatedTarget)
    }

    syncShieldState(windowElement)
    ownerDocument.addEventListener('focusin', handleFocusIn)
    windowElement.addEventListener('focusout', handleFocusOut)
    return () => {
      ownerDocument.removeEventListener('focusin', handleFocusIn)
      windowElement.removeEventListener('focusout', handleFocusOut)
      if (registeredExternalOwner) {
        registerOverlayFocusOwner(windowElement, undefined)
      }
    }
  }, [enclosingDialog, setShieldMounted, syncShieldState, windowRef])

  return {
    shouldMountEscapeShield: enclosingDialog !== null && shouldMountEscapeShield,
    handleOverlayActivity,
    getOpenOwnedOverlays
  }
}
