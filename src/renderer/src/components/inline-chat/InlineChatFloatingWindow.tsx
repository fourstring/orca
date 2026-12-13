import * as React from 'react'
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { DismissableLayer } from 'radix-ui/internal'
import { resolveEnclosingDialogContainer } from '@/components/editor/agent-selection/editor-surface-selection-readers'
import {
  PortalContainerContext,
  usePortalContainer
} from '@/components/ui/portal-container-context'
import { OverlayActivityOwner, OverlayFocusScope } from '@/components/ui/use-overlay-focus-scope'
import { getInlineChatCopy } from '@/i18n/inline-chat-copy'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { addViewportSizeChangeListener } from '@/lib/window-activity/viewport-size-change-listener'
import {
  MIN_INLINE_CHAT_FLOATING_HEIGHT,
  MIN_INLINE_CHAT_FLOATING_WIDTH,
  type InlineChatFloatingGeometry,
  type InlineChatFloatingViewport
} from '@/store/slices/inline-chat/inline-chat-floating-geometry'
import type { InlineChatAnchorRect } from '@/store/slices/inline-chat/inline-chat-store-types'
import {
  measureInlineChatFloatingSurfaceMetrics,
  useInlineChatFloatingSurfaceMetrics
} from './inline-chat-floating-window-container'
import {
  useInlineChatEnclosingDialogClose,
  useInlineChatEnclosingDialogLatch,
  useInlineChatOverlayOwnership
} from './inline-chat-floating-window-overlay-ownership'
import {
  INLINE_CHAT_RESIZE_HANDLES,
  readInlineChatViewport,
  shouldCloseInlineChatOnEscape
} from './inline-chat-floating-window-interaction'
import {
  resolveInlineChatFloatingGeometry,
  resolveInlineChatSizeLimits,
  type InlineChatFloatingBounds
} from './inline-chat-floating-window-layout'
import {
  useInlineChatFloatingPointerInteraction,
  type InlineChatPointerGeometryCommit
} from './inline-chat-floating-window-pointer'

export type InlineChatFloatingWindowProps = {
  open: boolean
  geometry: InlineChatFloatingGeometry
  anchorRect?: InlineChatAnchorRect | null
  portalContainer?: HTMLElement | null
  anchorElement?: Element | null
  /** Unique stable key per logical session (e.g. `thread:${sessionId}` or `draft:${draftId}`); distinct drafts must not share the `'draft'` fallback. */
  sessionBoundaryKey?: string | null
  header: React.ReactNode
  children: React.ReactNode
  onGeometryChange: (
    geometry: Partial<InlineChatFloatingGeometry>,
    viewport?: InlineChatFloatingViewport,
    options?: { persist?: boolean }
  ) => void
  onClose: () => void
  ariaLabel?: string
  className?: string
}

type FloatingWindowStyle = React.CSSProperties & {
  WebkitAppRegion: 'no-drag'
}

type ClippedGeometryOverride = {
  readonly container: HTMLElement | null
  readonly x?: number
  readonly y?: number
  readonly width?: number
  readonly height?: number
}

function buildClippedResizePersistPatch(
  commit: InlineChatPointerGeometryCommit,
  baseGeometry: InlineChatFloatingGeometry
): Partial<InlineChatFloatingGeometry> | null {
  if (!commit.clipBounds || commit.kind !== 'resize' || !commit.direction) {
    return null
  }
  const patch: Partial<InlineChatFloatingGeometry> = {}
  const { maxWidth, maxHeight } = resolveInlineChatSizeLimits(commit.viewport, commit.clipBounds)
  const resizedHorizontal = commit.direction.includes('e') || commit.direction.includes('w')
  const resizedVertical = commit.direction.includes('n') || commit.direction.includes('s')

  if (
    resizedHorizontal &&
    commit.geometry.width >= MIN_INLINE_CHAT_FLOATING_WIDTH &&
    !(commit.geometry.width === maxWidth && maxWidth < baseGeometry.width)
  ) {
    patch.width = commit.geometry.width
  }
  if (
    resizedVertical &&
    commit.geometry.height >= MIN_INLINE_CHAT_FLOATING_HEIGHT &&
    !(commit.geometry.height === maxHeight && maxHeight < baseGeometry.height)
  ) {
    patch.height = commit.geometry.height
  }
  return patch.width !== undefined || patch.height !== undefined ? patch : null
}

function InlineChatEnclosingDialogObserver({
  enclosingDialog,
  onEnclosingDialogClose
}: {
  enclosingDialog: HTMLElement | null
  onEnclosingDialogClose: () => void
}): null {
  useInlineChatEnclosingDialogClose(enclosingDialog, onEnclosingDialogClose)
  return null
}

function InlineChatFloatingWindowSurface({
  geometry,
  anchorRect,
  portalContainer,
  anchorElement,
  sessionBoundaryKey,
  header,
  children,
  onGeometryChange,
  onClose,
  onEnclosingDialogClose,
  ariaLabel,
  className
}: Omit<InlineChatFloatingWindowProps, 'open'> & {
  onEnclosingDialogClose: (closedSessionKey: string) => void
}): React.JSX.Element | null {
  const t = useTranslate()
  const resolvedAriaLabel = ariaLabel ?? getInlineChatCopy(t).openAction
  const inheritedPortalContainer = usePortalContainer()
  const resolvedContainer =
    portalContainer ??
    resolveEnclosingDialogContainer(anchorElement ?? null) ??
    inheritedPortalContainer ??
    (typeof document !== 'undefined' ? document.body : null)

  const enclosingDialog = useMemo(
    () => resolvedContainer?.closest<HTMLElement>('[role="dialog"]') ?? null,
    [resolvedContainer]
  )

  const windowRef = useRef<HTMLDivElement>(null)
  const headerRef = useRef<HTMLDivElement>(null)
  const [viewport, setViewport] = useState<InlineChatFloatingViewport>(() =>
    readInlineChatViewport(resolvedContainer?.ownerDocument.defaultView)
  )
  const [clippedOverride, setClippedOverride] = useState<ClippedGeometryOverride | null>(null)
  const sessionKey = sessionBoundaryKey ?? 'draft'
  const surfaceMetrics = useInlineChatFloatingSurfaceMetrics(resolvedContainer)
  const { shouldMountEscapeShield, handleOverlayActivity, getOpenOwnedOverlays } =
    useInlineChatOverlayOwnership(enclosingDialog, windowRef)
  const handleSessionEnclosingDialogClose = useCallback((): void => {
    onEnclosingDialogClose(sessionKey)
  }, [onEnclosingDialogClose, sessionKey])

  const effectiveGeometry = useMemo<InlineChatFloatingGeometry>(() => {
    if (surfaceMetrics.clipBounds === null || clippedOverride?.container !== resolvedContainer) {
      return geometry
    }
    return {
      width: clippedOverride.width ?? geometry.width,
      height: clippedOverride.height ?? geometry.height,
      x: clippedOverride.x !== undefined ? clippedOverride.x : geometry.x,
      y: clippedOverride.y !== undefined ? clippedOverride.y : geometry.y
    }
  }, [clippedOverride, geometry, resolvedContainer, surfaceMetrics.clipBounds])

  const resolvedGeometry = useMemo(
    () =>
      resolveInlineChatFloatingGeometry(
        effectiveGeometry,
        viewport,
        anchorRect,
        surfaceMetrics.clipBounds
      ),
    [anchorRect, effectiveGeometry, surfaceMetrics.clipBounds, viewport]
  )

  const getLiveClipBounds = useCallback(
    (liveViewport: InlineChatFloatingViewport): InlineChatFloatingBounds | null =>
      measureInlineChatFloatingSurfaceMetrics(resolvedContainer, liveViewport).clipBounds,
    [resolvedContainer]
  )

  const commitInteractionGeometry = useCallback(
    (commit: InlineChatPointerGeometryCommit): void => {
      if (commit.clipBounds === null) {
        setClippedOverride(null)
        const patch: Partial<InlineChatFloatingGeometry> =
          commit.kind === 'drag'
            ? { x: commit.geometry.x, y: commit.geometry.y }
            : {
                x: commit.geometry.x,
                y: commit.geometry.y,
                width: commit.geometry.width,
                height: commit.geometry.height
              }
        latestPropsRef.current.onGeometryChange(patch, commit.viewport, {
          persist: commit.persist
        })
        return
      }

      const resizedHorizontal =
        commit.kind === 'resize' &&
        (commit.direction?.includes('e') || commit.direction?.includes('w'))
      const resizedVertical =
        commit.kind === 'resize' &&
        (commit.direction?.includes('n') || commit.direction?.includes('s'))

      setClippedOverride((previous) => {
        const base = previous?.container === resolvedContainer ? previous : null
        return {
          container: resolvedContainer,
          x: commit.geometry.x,
          y: commit.geometry.y,
          ...(resizedHorizontal
            ? { width: commit.geometry.width }
            : base?.width !== undefined
              ? { width: base.width }
              : {}),
          ...(resizedVertical
            ? { height: commit.geometry.height }
            : base?.height !== undefined
              ? { height: base.height }
              : {})
        }
      })

      if (commit.persist && commit.kind === 'resize') {
        const persistPatch = buildClippedResizePersistPatch(commit, latestPropsRef.current.geometry)
        if (persistPatch) {
          // Omit transient viewport so the store preserves untouched preferred axes and body position.
          latestPropsRef.current.onGeometryChange(persistPatch, undefined, { persist: true })
        }
      }
    },
    [resolvedContainer]
  )

  const latestPropsRef = useRef({
    geometry,
    resolvedGeometry,
    getLiveClipBounds,
    commitInteractionGeometry,
    onGeometryChange,
    onClose
  })
  useLayoutEffect(() => {
    latestPropsRef.current = {
      geometry,
      resolvedGeometry,
      getLiveClipBounds,
      commitInteractionGeometry,
      onGeometryChange,
      onClose
    }
  }, [
    commitInteractionGeometry,
    geometry,
    getLiveClipBounds,
    onClose,
    onGeometryChange,
    resolvedGeometry
  ])

  useEffect(() => {
    const ownerView = resolvedContainer?.ownerDocument.defaultView ?? window
    setViewport(readInlineChatViewport(ownerView))
    return addViewportSizeChangeListener(() => {
      setViewport(readInlineChatViewport(ownerView))
    }, ownerView)
  }, [resolvedContainer])

  const { activeInteraction, handleWindowPointerDown, handleResizePointerDown } =
    useInlineChatFloatingPointerInteraction({
      windowRef,
      headerRef,
      latestRef: latestPropsRef
    })

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>): void => {
      if (!shouldCloseInlineChatOnEscape(event, windowRef.current, getOpenOwnedOverlays())) {
        return
      }
      event.preventDefault()
      event.stopPropagation()
      latestPropsRef.current.onClose()
    },
    [getOpenOwnedOverlays]
  )

  const { originOffset } = surfaceMetrics
  const windowStyle = useMemo<FloatingWindowStyle>(
    () => ({
      left: (resolvedGeometry.x - originOffset.x) / originOffset.scaleX,
      top: (resolvedGeometry.y - originOffset.y) / originOffset.scaleY,
      width: resolvedGeometry.width,
      height: resolvedGeometry.height,
      WebkitAppRegion: 'no-drag'
    }),
    [
      originOffset.scaleX,
      originOffset.scaleY,
      originOffset.x,
      originOffset.y,
      resolvedGeometry.height,
      resolvedGeometry.width,
      resolvedGeometry.x,
      resolvedGeometry.y
    ]
  )

  if (!resolvedContainer) {
    return null
  }

  const windowElement = (
    <div
      ref={windowRef}
      data-slot="inline-chat-floating-window"
      role="region"
      aria-label={resolvedAriaLabel}
      tabIndex={-1}
      style={windowStyle}
      className={cn(
        'fixed z-40 flex flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-floating outline-none motion-reduce:transition-none',
        activeInteraction !== null && 'select-none',
        activeInteraction === 'drag' && 'cursor-grabbing',
        className
      )}
      onPointerDown={handleWindowPointerDown}
      onKeyDown={handleKeyDown}
    >
      <div ref={headerRef} data-slot="inline-chat-floating-header" className="shrink-0">
        {header}
      </div>
      <div
        data-slot="inline-chat-floating-body"
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <Fragment key={sessionKey}>{children}</Fragment>
      </div>
      {INLINE_CHAT_RESIZE_HANDLES.map((handle) => (
        <div
          key={handle.direction}
          aria-hidden="true"
          data-no-drag="true"
          data-inline-chat-resize-handle={handle.direction}
          className={handle.className}
          onPointerDown={handleResizePointerDown}
        />
      ))}
    </div>
  )

  return (
    <>
      <InlineChatEnclosingDialogObserver
        key={sessionKey}
        enclosingDialog={enclosingDialog}
        onEnclosingDialogClose={handleSessionEnclosingDialogClose}
      />
      {createPortal(
        <PortalContainerContext value={resolvedContainer}>
          <OverlayActivityOwner.Provider value={handleOverlayActivity}>
            <OverlayFocusScope value={windowRef}>{windowElement}</OverlayFocusScope>
          </OverlayActivityOwner.Provider>
          {shouldMountEscapeShield ? (
            // Non-dismissing layer demotes the enclosing Dialog's capture-phase Esc while focus stays in this window or its owned overlays.
            <DismissableLayer.DismissableLayer
              aria-hidden="true"
              data-slot="inline-chat-enclosing-dialog-escape-shield"
              className="pointer-events-none fixed size-0 overflow-hidden"
            />
          ) : null}
        </PortalContainerContext>,
        resolvedContainer
      )}
    </>
  )
}

export function InlineChatFloatingWindow({
  open,
  ...props
}: InlineChatFloatingWindowProps): React.JSX.Element | null {
  const sessionKey = props.sessionBoundaryKey ?? 'draft'
  const { isDetachedForSession, handleEnclosingDialogClose } = useInlineChatEnclosingDialogLatch(
    open,
    sessionKey,
    props.onClose
  )

  // Immediately unmount children on close or enclosing Dialog dismissal so listeners and effects tear down without waiting on external open state.
  if (!open || isDetachedForSession) {
    return null
  }
  return (
    <InlineChatFloatingWindowSurface
      {...props}
      onEnclosingDialogClose={handleEnclosingDialogClose}
    />
  )
}
