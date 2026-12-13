import {
  DEFAULT_INLINE_CHAT_FLOATING_HEIGHT,
  DEFAULT_INLINE_CHAT_FLOATING_WIDTH,
  MAX_INLINE_CHAT_VIEWPORT_RATIO,
  MIN_INLINE_CHAT_FLOATING_HEIGHT,
  MIN_INLINE_CHAT_FLOATING_WIDTH,
  type InlineChatFloatingGeometry,
  type InlineChatFloatingViewport
} from '@/store/slices/inline-chat/inline-chat-floating-geometry'
import type { InlineChatAnchorRect } from '@/store/slices/inline-chat/inline-chat-store-types'

export type InlineChatResizeDirection = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'
export type InlineChatFloatingBounds = {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}
export type InlineChatResolvedGeometry = {
  readonly width: number
  readonly height: number
  readonly x: number
  readonly y: number
}
type InlineChatSizeLimits = {
  readonly minWidth: number
  readonly maxWidth: number
  readonly minHeight: number
  readonly maxHeight: number
}

export const INLINE_CHAT_ANCHOR_GAP_PX = 8
export const INLINE_CHAT_VIEWPORT_MARGIN_PX = 24

const finiteOr = (value: number, fallback: number): number =>
  Number.isFinite(value) ? value : fallback
const clampNum = (value: number, min: number, max: number): number =>
  Math.round(Math.min(max, Math.max(min, value)))

function hasValidAnchorRect(
  anchorRect?: InlineChatAnchorRect | null
): anchorRect is InlineChatAnchorRect {
  return (
    anchorRect != null &&
    Number.isFinite(anchorRect.left) &&
    Number.isFinite(anchorRect.top) &&
    Number.isFinite(anchorRect.width) &&
    Number.isFinite(anchorRect.height)
  )
}

function resolveAxisBounds(
  size: number,
  span: number,
  padding: number
): { min: number; max: number } {
  if (!Number.isFinite(span) || span <= 0) {
    return { min: 0, max: span === 0 ? 0 : Number.POSITIVE_INFINITY }
  }
  const maxEdge = Math.max(0, span - size)
  const safePadding = maxEdge >= padding * 2 ? padding : Math.floor(maxEdge / 2)
  return { min: safePadding, max: Math.max(safePadding, maxEdge - safePadding) }
}

function clampAxisInFrame(
  value: number,
  size: number,
  origin: number,
  span: number,
  padding: number
): number {
  const { min, max } = resolveAxisBounds(size, span, padding)
  return Number.isFinite(max)
    ? Math.round(origin + Math.min(max, Math.max(min, value - origin)))
    : Math.round(origin + Math.max(0, value - origin))
}

function resolvePlacementFrame(
  viewport: InlineChatFloatingViewport,
  bounds?: InlineChatFloatingBounds | null
): InlineChatFloatingBounds {
  if (bounds) {
    return {
      left: Math.round(finiteOr(bounds.left, 0)),
      top: Math.round(finiteOr(bounds.top, 0)),
      width: Number.isFinite(bounds.width) ? Math.max(0, Math.floor(bounds.width)) : 0,
      height: Number.isFinite(bounds.height) ? Math.max(0, Math.floor(bounds.height)) : 0
    }
  }
  return {
    left: 0,
    top: 0,
    width: Number.isFinite(viewport.width) && viewport.width > 0 ? viewport.width : 0,
    height: Number.isFinite(viewport.height) && viewport.height > 0 ? viewport.height : 0
  }
}

function viewportMaxAxis(span: number, minSize: number): number {
  return Number.isFinite(span) && span > 0
    ? Math.max(minSize, Math.floor(span * MAX_INLINE_CHAT_VIEWPORT_RATIO))
    : Number.POSITIVE_INFINITY
}

function axisSizeLimits(
  viewportSpan: number,
  boundSpan: number | undefined,
  minDefault: number
): { min: number; max: number } {
  const viewportMax = viewportMaxAxis(viewportSpan, minDefault)
  if (boundSpan === undefined) {
    return { min: minDefault, max: viewportMax }
  }
  const available = Number.isFinite(boundSpan)
    ? Math.max(0, Math.floor(boundSpan))
    : Number.POSITIVE_INFINITY
  const min = Math.min(minDefault, available)
  return { min, max: Math.max(min, Math.min(viewportMax, available)) }
}

export function resolveInlineChatSizeLimits(
  viewport: InlineChatFloatingViewport,
  bounds?: InlineChatFloatingBounds | null
): InlineChatSizeLimits {
  const x = axisSizeLimits(viewport.width, bounds?.width, MIN_INLINE_CHAT_FLOATING_WIDTH)
  const y = axisSizeLimits(viewport.height, bounds?.height, MIN_INLINE_CHAT_FLOATING_HEIGHT)
  return { minWidth: x.min, maxWidth: x.max, minHeight: y.min, maxHeight: y.max }
}

function clampSizeInLimits(
  size: Pick<InlineChatFloatingGeometry, 'width' | 'height'>,
  limits: InlineChatSizeLimits
) {
  return {
    width: clampNum(
      finiteOr(size.width, DEFAULT_INLINE_CHAT_FLOATING_WIDTH),
      limits.minWidth,
      limits.maxWidth
    ),
    height: clampNum(
      finiteOr(size.height, DEFAULT_INLINE_CHAT_FLOATING_HEIGHT),
      limits.minHeight,
      limits.maxHeight
    )
  }
}

export function computeInlineChatInitialPosition(
  size: Pick<InlineChatFloatingGeometry, 'width' | 'height'>,
  viewport: InlineChatFloatingViewport,
  anchorRect?: InlineChatAnchorRect | null,
  bounds?: InlineChatFloatingBounds | null
): { x: number; y: number } {
  const frame = resolvePlacementFrame(viewport, bounds)
  const { width, height } = clampSizeInLimits(size, resolveInlineChatSizeLimits(viewport, bounds))
  const spanX = frame.width > 0 ? frame.width : Number.POSITIVE_INFINITY
  const spanY = frame.height > 0 ? frame.height : Number.POSITIVE_INFINITY

  if (!hasValidAnchorRect(anchorRect)) {
    const margin = INLINE_CHAT_VIEWPORT_MARGIN_PX
    const rawX = frame.width > 0 ? frame.left + frame.width - width - margin : frame.left + margin
    const rawY = frame.height > 0 ? frame.top + frame.height - height - margin : frame.top + margin
    return {
      x: clampAxisInFrame(rawX, width, frame.left, spanX, margin),
      y: clampAxisInFrame(rawY, height, frame.top, spanY, margin)
    }
  }

  const gap = INLINE_CHAT_ANCHOR_GAP_PX
  const anchorRight = anchorRect.left + Math.max(0, anchorRect.width)
  const anchorBottom = anchorRect.top + Math.max(0, anchorRect.height)
  const xBounds = resolveAxisBounds(width, spanX, gap)
  const yBounds = resolveAxisBounds(height, spanY, gap)

  // Prefer right -> below -> above -> left so the floating window avoids occluding the selection.
  let rawX = anchorRect.left
  let rawY = anchorRect.top
  const rightX = anchorRight + gap
  const belowY = anchorBottom + gap
  const aboveY = anchorRect.top - gap - height
  const leftX = anchorRect.left - gap - width

  if (rightX <= frame.left + xBounds.max) {
    rawX = rightX
  } else if (belowY <= frame.top + yBounds.max) {
    rawY = belowY
  } else if (aboveY >= frame.top + yBounds.min) {
    rawY = aboveY
  } else if (leftX >= frame.left + xBounds.min) {
    rawX = leftX
  } else {
    const spaceBelow = frame.height > 0 ? frame.top + frame.height - anchorBottom : 1
    rawY = spaceBelow >= anchorRect.top - frame.top ? belowY : aboveY
  }

  return {
    x: clampAxisInFrame(rawX, width, frame.left, spanX, gap),
    y: clampAxisInFrame(rawY, height, frame.top, spanY, gap)
  }
}

export function resolveInlineChatFloatingGeometry(
  geometry: InlineChatFloatingGeometry,
  viewport: InlineChatFloatingViewport,
  anchorRect?: InlineChatAnchorRect | null,
  bounds?: InlineChatFloatingBounds | null
): InlineChatResolvedGeometry {
  const frame = resolvePlacementFrame(viewport, bounds)
  const { width, height } = clampSizeInLimits(
    geometry,
    resolveInlineChatSizeLimits(viewport, bounds)
  )
  const spanX = bounds || frame.width > 0 ? frame.width : Number.POSITIVE_INFINITY
  const spanY = bounds || frame.height > 0 ? frame.height : Number.POSITIVE_INFINITY
  const hasX = geometry.x !== null && Number.isFinite(geometry.x)
  const hasY = geometry.y !== null && Number.isFinite(geometry.y)
  const initial =
    hasX && hasY
      ? null
      : computeInlineChatInitialPosition({ width, height }, viewport, anchorRect, bounds)

  return {
    width,
    height,
    x: hasX ? clampAxisInFrame(geometry.x!, width, frame.left, spanX, 0) : initial!.x,
    y: hasY ? clampAxisInFrame(geometry.y!, height, frame.top, spanY, 0) : initial!.y
  }
}

export function computeInlineChatDraggedPosition(
  startGeometry: InlineChatResolvedGeometry,
  deltaX: number,
  deltaY: number,
  viewport: InlineChatFloatingViewport,
  bounds?: InlineChatFloatingBounds | null
): InlineChatResolvedGeometry {
  return resolveInlineChatFloatingGeometry(
    {
      width: startGeometry.width,
      height: startGeometry.height,
      x: startGeometry.x + finiteOr(deltaX, 0),
      y: startGeometry.y + finiteOr(deltaY, 0)
    },
    viewport,
    null,
    bounds
  )
}

function resizeAxis(
  origin: number,
  size: number,
  delta: number,
  edge: -1 | 0 | 1,
  limits: { min: number; max: number; bound: number; span: number; bounded: boolean }
): { origin: number; size: number } {
  if (edge === -1) {
    // Keep the far edge pinned even when hitting minSize, maxSize, or the container's leading bound.
    const pinnedEnd = origin + size
    const nextSize = clampNum(
      size - delta,
      limits.min,
      Math.max(limits.min, Math.min(limits.max, pinnedEnd - limits.bound))
    )
    return { origin: Math.max(limits.bound, pinnedEnd - nextSize), size: nextSize }
  }
  if (edge === 1) {
    const maxBound = limits.bound + limits.span
    const endMax = limits.bounded
      ? Math.max(limits.min, Math.min(limits.max, maxBound - origin))
      : limits.max
    const nextSize = clampNum(size + delta, limits.min, endMax)
    const nextOrigin = limits.bounded
      ? Math.min(origin, Math.max(limits.bound, maxBound - nextSize))
      : Math.max(limits.bound, origin)
    return { origin: nextOrigin, size: nextSize }
  }
  return { origin, size }
}

export function computeInlineChatResizedGeometry(
  startGeometry: InlineChatResolvedGeometry,
  direction: InlineChatResizeDirection,
  deltaX: number,
  deltaY: number,
  viewport: InlineChatFloatingViewport,
  bounds?: InlineChatFloatingBounds | null
): InlineChatResolvedGeometry {
  const frame = resolvePlacementFrame(viewport, bounds)
  const { minWidth, maxWidth, minHeight, maxHeight } = resolveInlineChatSizeLimits(viewport, bounds)
  const hasBounds = bounds != null
  const h = resizeAxis(
    startGeometry.x,
    startGeometry.width,
    finiteOr(deltaX, 0),
    direction.includes('w') ? -1 : direction.includes('e') ? 1 : 0,
    {
      min: minWidth,
      max: maxWidth,
      bound: frame.left,
      span: frame.width,
      bounded: hasBounds || frame.width > 0
    }
  )
  const v = resizeAxis(
    startGeometry.y,
    startGeometry.height,
    finiteOr(deltaY, 0),
    direction.includes('n') ? -1 : direction.includes('s') ? 1 : 0,
    {
      min: minHeight,
      max: maxHeight,
      bound: frame.top,
      span: frame.height,
      bounded: hasBounds || frame.height > 0
    }
  )
  return resolveInlineChatFloatingGeometry(
    { width: h.size, height: v.size, x: h.origin, y: v.origin },
    viewport,
    null,
    bounds
  )
}
