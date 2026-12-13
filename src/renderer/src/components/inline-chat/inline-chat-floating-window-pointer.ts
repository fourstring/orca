import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type * as React from 'react'
import type { InlineChatFloatingViewport } from '@/store/slices/inline-chat/inline-chat-floating-geometry'
import {
  isInlineChatResizeDirection,
  isInlineChatWindowDragTarget,
  readInlineChatViewport
} from './inline-chat-floating-window-interaction'
import {
  computeInlineChatDraggedPosition,
  computeInlineChatResizedGeometry,
  type InlineChatFloatingBounds,
  type InlineChatResizeDirection,
  type InlineChatResolvedGeometry
} from './inline-chat-floating-window-layout'

export type InlineChatPointerInteractionKind = 'drag' | 'resize'

export type InlineChatPointerGeometryCommit = {
  readonly kind: InlineChatPointerInteractionKind
  readonly direction?: InlineChatResizeDirection
  readonly geometry: InlineChatResolvedGeometry
  readonly viewport: InlineChatFloatingViewport
  readonly clipBounds: InlineChatFloatingBounds | null
  readonly persist: boolean
}

type ActivePointerInteraction =
  | {
      readonly kind: 'drag'
      readonly pointerId: number
      readonly captureTarget: HTMLElement
      readonly startClientX: number
      readonly startClientY: number
      readonly startGeometry: InlineChatResolvedGeometry
      latestGeometry: InlineChatResolvedGeometry
      moved: boolean
      readonly teardown: () => void
    }
  | {
      readonly kind: 'resize'
      readonly direction: InlineChatResizeDirection
      readonly pointerId: number
      readonly captureTarget: HTMLElement
      readonly startClientX: number
      readonly startClientY: number
      readonly startGeometry: InlineChatResolvedGeometry
      latestGeometry: InlineChatResolvedGeometry
      moved: boolean
      readonly teardown: () => void
    }

type InlineChatFloatingPointerOptions = {
  readonly windowRef: React.RefObject<HTMLDivElement | null>
  readonly headerRef: React.RefObject<HTMLDivElement | null>
  readonly resolvedGeometry: InlineChatResolvedGeometry
  readonly getLiveClipBounds: (
    viewport: InlineChatFloatingViewport
  ) => InlineChatFloatingBounds | null
  readonly commitInteractionGeometry: (commit: InlineChatPointerGeometryCommit) => void
}

function setPointerCaptureSafely(target: HTMLElement, pointerId: number): void {
  try {
    target.setPointerCapture(pointerId)
  } catch {
    // Synthetic pointer events without an active browser pointer cannot acquire capture.
  }
}

function releasePointerCaptureSafely(target: HTMLElement, pointerId: number): void {
  try {
    if (target.hasPointerCapture(pointerId)) {
      target.releasePointerCapture(pointerId)
    }
  } catch {
    // Ignore when the target is detached or capture was already released.
  }
}

function areResolvedGeometriesEqual(
  left: InlineChatResolvedGeometry,
  right: InlineChatResolvedGeometry
): boolean {
  return (
    left.x === right.x &&
    left.y === right.y &&
    left.width === right.width &&
    left.height === right.height
  )
}

export function useInlineChatFloatingPointerInteraction({
  windowRef,
  headerRef,
  resolvedGeometry,
  getLiveClipBounds,
  commitInteractionGeometry
}: InlineChatFloatingPointerOptions): {
  readonly activeInteraction: InlineChatPointerInteractionKind | null
  readonly handleWindowPointerDown: (event: React.PointerEvent<HTMLDivElement>) => void
  readonly handleResizePointerDown: (event: React.PointerEvent<HTMLDivElement>) => void
} {
  const latestRef = useRef({
    resolvedGeometry,
    getLiveClipBounds,
    commitInteractionGeometry
  })
  useLayoutEffect(() => {
    latestRef.current = {
      resolvedGeometry,
      getLiveClipBounds,
      commitInteractionGeometry
    }
  }, [commitInteractionGeometry, getLiveClipBounds, resolvedGeometry])
  const interactionRef = useRef<ActivePointerInteraction | null>(null)
  const [activeInteraction, setActiveInteraction] =
    useState<InlineChatPointerInteractionKind | null>(null)

  useEffect(() => {
    return () => {
      const active = interactionRef.current
      if (!active) {
        return
      }
      interactionRef.current = null
      active.teardown()
      releasePointerCaptureSafely(active.captureTarget, active.pointerId)
    }
  }, [])

  const beginPointerInteraction = useCallback(
    (
      spec:
        | { readonly kind: 'drag' }
        | { readonly kind: 'resize'; readonly direction: InlineChatResizeDirection },
      event: React.PointerEvent<HTMLElement>
    ): void => {
      if (interactionRef.current !== null) {
        return
      }
      const captureTarget = event.currentTarget
      const ownerView = captureTarget.ownerDocument.defaultView ?? window
      const pointerId = event.pointerId
      const startGeometry = latestRef.current.resolvedGeometry

      const handlePointerMove = (moveEvent: PointerEvent): void => {
        const current = interactionRef.current
        if (!current || current.pointerId !== moveEvent.pointerId) {
          return
        }
        const dx = moveEvent.clientX - current.startClientX
        const dy = moveEvent.clientY - current.startClientY
        if (!current.moved && dx === 0 && dy === 0) {
          return
        }
        const liveViewport = readInlineChatViewport(ownerView)
        const liveClipBounds = latestRef.current.getLiveClipBounds(liveViewport)
        const nextGeometry =
          current.kind === 'drag'
            ? computeInlineChatDraggedPosition(
                current.startGeometry,
                dx,
                dy,
                liveViewport,
                liveClipBounds
              )
            : computeInlineChatResizedGeometry(
                current.startGeometry,
                current.direction,
                dx,
                dy,
                liveViewport,
                liveClipBounds
              )
        if (areResolvedGeometriesEqual(current.latestGeometry, nextGeometry)) {
          return
        }
        current.moved = true
        current.latestGeometry = nextGeometry
        latestRef.current.commitInteractionGeometry({
          kind: current.kind,
          ...(current.kind === 'resize' ? { direction: current.direction } : {}),
          geometry: nextGeometry,
          viewport: liveViewport,
          clipBounds: liveClipBounds,
          persist: false
        })
      }

      const finishInteraction = (endPointerId: number): void => {
        const current = interactionRef.current
        if (!current || current.pointerId !== endPointerId) {
          return
        }
        // Clear ref before releasing capture so synchronous lostpointercapture cannot double-commit.
        interactionRef.current = null
        current.teardown()
        setActiveInteraction(null)
        releasePointerCaptureSafely(current.captureTarget, current.pointerId)
        if (!current.moved) {
          return
        }
        const liveViewport = readInlineChatViewport(ownerView)
        const liveClipBounds = latestRef.current.getLiveClipBounds(liveViewport)
        latestRef.current.commitInteractionGeometry({
          kind: current.kind,
          ...(current.kind === 'resize' ? { direction: current.direction } : {}),
          geometry: current.latestGeometry,
          viewport: liveViewport,
          clipBounds: liveClipBounds,
          persist: true
        })
      }

      const handlePointerEnd = (endEvent: PointerEvent): void => {
        finishInteraction(endEvent.pointerId)
      }

      const handleLostCapture = (lostEvent: PointerEvent): void => {
        finishInteraction(lostEvent.pointerId)
      }

      const teardown = (): void => {
        ownerView.removeEventListener('pointermove', handlePointerMove, true)
        ownerView.removeEventListener('pointerup', handlePointerEnd, true)
        ownerView.removeEventListener('pointercancel', handlePointerEnd, true)
        captureTarget.removeEventListener('lostpointercapture', handleLostCapture)
      }

      interactionRef.current =
        spec.kind === 'drag'
          ? {
              kind: 'drag',
              pointerId,
              captureTarget,
              startClientX: event.clientX,
              startClientY: event.clientY,
              startGeometry,
              latestGeometry: startGeometry,
              moved: false,
              teardown
            }
          : {
              kind: 'resize',
              direction: spec.direction,
              pointerId,
              captureTarget,
              startClientX: event.clientX,
              startClientY: event.clientY,
              startGeometry,
              latestGeometry: startGeometry,
              moved: false,
              teardown
            }

      setActiveInteraction(spec.kind)
      ownerView.addEventListener('pointermove', handlePointerMove, true)
      ownerView.addEventListener('pointerup', handlePointerEnd, true)
      ownerView.addEventListener('pointercancel', handlePointerEnd, true)
      captureTarget.addEventListener('lostpointercapture', handleLostCapture)
      setPointerCaptureSafely(captureTarget, pointerId)
    },
    []
  )

  const handleWindowPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>): void => {
      if (event.button !== 0) {
        return
      }
      if (!isInlineChatWindowDragTarget(event.target, headerRef.current, windowRef.current)) {
        return
      }
      event.preventDefault()
      windowRef.current?.focus({ preventScroll: true })
      beginPointerInteraction({ kind: 'drag' }, event)
    },
    [beginPointerInteraction, headerRef, windowRef]
  )

  const handleResizePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>): void => {
      if (event.button !== 0) {
        return
      }
      const direction = event.currentTarget.dataset.inlineChatResizeHandle
      if (!isInlineChatResizeDirection(direction)) {
        return
      }
      event.preventDefault()
      event.stopPropagation()
      beginPointerInteraction({ kind: 'resize', direction }, event)
    },
    [beginPointerInteraction]
  )

  return {
    activeInteraction,
    handleWindowPointerDown,
    handleResizePointerDown
  }
}
