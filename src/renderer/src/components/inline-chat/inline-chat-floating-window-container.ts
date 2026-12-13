import { useLayoutEffect, useState } from 'react'
import { addViewportSizeChangeListener } from '@/lib/window-activity/viewport-size-change-listener'
import type { InlineChatFloatingViewport } from '@/store/slices/inline-chat/inline-chat-floating-geometry'
import { readInlineChatViewport } from './inline-chat-floating-window-interaction'
import type { InlineChatFloatingBounds } from './inline-chat-floating-window-layout'

export type FixedContainingBlockOrigin = {
  readonly x: number
  readonly y: number
  readonly scaleX: number
  readonly scaleY: number
}

export type InlineChatFloatingSurfaceMetrics = {
  readonly originOffset: FixedContainingBlockOrigin
  readonly clipBounds: InlineChatFloatingBounds | null
}

export const ZERO_FIXED_ORIGIN: FixedContainingBlockOrigin = {
  x: 0,
  y: 0,
  scaleX: 1,
  scaleY: 1
}

export const DEFAULT_SURFACE_METRICS: InlineChatFloatingSurfaceMetrics = {
  originOffset: ZERO_FIXED_ORIGIN,
  clipBounds: null
}

const FIXED_CONTAIN_TOKENS = new Set(['paint', 'layout', 'strict', 'content'])
const FIXED_WILL_CHANGE_TOKENS = new Set([
  'transform',
  'translate',
  'scale',
  'rotate',
  'perspective',
  'filter',
  'backdrop-filter',
  'contain'
])
const CLIPPING_OVERFLOW_VALUES = new Set(['hidden', 'clip', 'scroll', 'auto', 'overlay'])

function isActiveCssValue(value: string | undefined): boolean {
  if (!value) {
    return false
  }
  const normalized = value.trim().toLowerCase()
  return (
    normalized !== '' && normalized !== 'none' && normalized !== 'auto' && normalized !== 'normal'
  )
}

function hasAnyCssToken(value: string | undefined, tokens: ReadonlySet<string>): boolean {
  if (!value) {
    return false
  }
  for (const token of value.toLowerCase().split(/[\s,]+/)) {
    if (token && tokens.has(token)) {
      return true
    }
  }
  return false
}

function isClippingOverflow(value: string | undefined): boolean {
  return value !== undefined && CLIPPING_OVERFLOW_VALUES.has(value.trim().toLowerCase())
}

function normalizeScale(renderedSize: number, layoutSize: number): number {
  if (layoutSize <= 0 || !Number.isFinite(renderedSize) || renderedSize <= 0) {
    return 1
  }
  const ratio = renderedSize / layoutSize
  if (!Number.isFinite(ratio) || ratio <= 0.01) {
    return 1
  }
  return Math.abs(ratio - 1) < 0.001 ? 1 : ratio
}

export function establishesFixedContainingBlock(element: Element): boolean {
  const view = element.ownerDocument.defaultView
  if (!view) {
    return false
  }
  const style = view.getComputedStyle(element)
  return (
    isActiveCssValue(style.transform) ||
    isActiveCssValue(style.translate) ||
    isActiveCssValue(style.scale) ||
    isActiveCssValue(style.rotate) ||
    isActiveCssValue(style.perspective) ||
    isActiveCssValue(style.filter) ||
    isActiveCssValue(style.backdropFilter) ||
    isActiveCssValue(style.getPropertyValue('-webkit-backdrop-filter')) ||
    hasAnyCssToken(style.contain, FIXED_CONTAIN_TOKENS) ||
    hasAnyCssToken(style.willChange, FIXED_WILL_CHANGE_TOKENS)
  )
}

export function findFixedContainingBlock(container: HTMLElement | null): HTMLElement | null {
  if (!container) {
    return null
  }
  const ownerDocument = container.ownerDocument
  if (container === ownerDocument.body || container === ownerDocument.documentElement) {
    return null
  }
  for (
    let current: HTMLElement | null = container;
    current !== null && current !== ownerDocument.body && current !== ownerDocument.documentElement;
    current = current.parentElement
  ) {
    if (establishesFixedContainingBlock(current)) {
      return current
    }
  }
  return null
}

function collectAncestorChain(start: HTMLElement): HTMLElement[] {
  const ownerDocument = start.ownerDocument
  const ancestors: HTMLElement[] = []
  for (
    let current: HTMLElement | null = start;
    current !== null && current !== ownerDocument.body && current !== ownerDocument.documentElement;
    current = current.parentElement
  ) {
    ancestors.push(current)
  }
  return ancestors
}

export function measureInlineChatFloatingSurfaceMetrics(
  resolvedContainer: HTMLElement | null,
  viewportOverride?: InlineChatFloatingViewport
): InlineChatFloatingSurfaceMetrics {
  const containingBlock = findFixedContainingBlock(resolvedContainer)
  if (!containingBlock) {
    return DEFAULT_SURFACE_METRICS
  }

  const ownerDocument = containingBlock.ownerDocument
  const view = ownerDocument.defaultView
  const viewport = viewportOverride ?? readInlineChatViewport(view)
  const cbRect = containingBlock.getBoundingClientRect()
  const cbScaleX = normalizeScale(cbRect.width, containingBlock.offsetWidth)
  const cbScaleY = normalizeScale(cbRect.height, containingBlock.offsetHeight)
  const originOffset: FixedContainingBlockOrigin = {
    x: Number.isFinite(cbRect.left)
      ? cbRect.left + containingBlock.clientLeft * cbScaleX - containingBlock.scrollLeft * cbScaleX
      : 0,
    y: Number.isFinite(cbRect.top)
      ? cbRect.top + containingBlock.clientTop * cbScaleY - containingBlock.scrollTop * cbScaleY
      : 0,
    scaleX: cbScaleX,
    scaleY: cbScaleY
  }

  let hasClip = false
  let left = 0
  let top = 0
  let right = viewport.width
  let bottom = viewport.height

  for (const ancestor of collectAncestorChain(containingBlock)) {
    const style = view?.getComputedStyle(ancestor)
    if (!style) {
      continue
    }
    const clipsX = isClippingOverflow(style.overflowX)
    const clipsY = isClippingOverflow(style.overflowY)
    if (!clipsX && !clipsY) {
      continue
    }
    const rect = ancestor.getBoundingClientRect()
    const scaleX = normalizeScale(rect.width, ancestor.offsetWidth)
    const scaleY = normalizeScale(rect.height, ancestor.offsetHeight)
    if (clipsX) {
      hasClip = true
      const portLeft = rect.left + ancestor.clientLeft * scaleX
      const portRight = Math.min(rect.right, portLeft + ancestor.clientWidth * scaleX)
      left = Math.max(left, portLeft)
      right = Math.min(right, portRight)
    }
    if (clipsY) {
      hasClip = true
      const portTop = rect.top + ancestor.clientTop * scaleY
      const portBottom = Math.min(rect.bottom, portTop + ancestor.clientHeight * scaleY)
      top = Math.max(top, portTop)
      bottom = Math.min(bottom, portBottom)
    }
  }

  if (!hasClip) {
    return { originOffset, clipBounds: null }
  }

  const clampedLeft = Math.ceil(left)
  const clampedTop = Math.ceil(top)
  const clampedRight = Math.floor(right)
  const clampedBottom = Math.floor(bottom)
  return {
    originOffset,
    clipBounds: {
      left: clampedLeft,
      top: clampedTop,
      width: Math.max(0, clampedRight - clampedLeft),
      height: Math.max(0, clampedBottom - clampedTop)
    }
  }
}

function areClipBoundsEqual(
  left: InlineChatFloatingBounds | null,
  right: InlineChatFloatingBounds | null
): boolean {
  if (left === right) {
    return true
  }
  if (!left || !right) {
    return false
  }
  return (
    left.left === right.left &&
    left.top === right.top &&
    left.width === right.width &&
    left.height === right.height
  )
}

function areSurfaceMetricsEqual(
  left: InlineChatFloatingSurfaceMetrics,
  right: InlineChatFloatingSurfaceMetrics
): boolean {
  return (
    left.originOffset.x === right.originOffset.x &&
    left.originOffset.y === right.originOffset.y &&
    left.originOffset.scaleX === right.originOffset.scaleX &&
    left.originOffset.scaleY === right.originOffset.scaleY &&
    areClipBoundsEqual(left.clipBounds, right.clipBounds)
  )
}

function observeFloatingSurface(containingBlock: HTMLElement, update: () => void) {
  const view = containingBlock.ownerDocument.defaultView ?? window
  const removeViewportListener = addViewportSizeChangeListener(update, view)
  view.addEventListener('scroll', update, { passive: true })
  const resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
  const elements = collectAncestorChain(containingBlock)
  const events = [
    'animationstart',
    'animationend',
    'animationcancel',
    'transitionend',
    'transitioncancel'
  ]
  for (const element of elements) {
    element.addEventListener('scroll', update, { passive: true })
    for (const event of events) {
      element.addEventListener(event, update)
    }
    resizeObserver?.observe(element)
  }
  return () => {
    removeViewportListener()
    view.removeEventListener('scroll', update)
    for (const element of elements) {
      element.removeEventListener('scroll', update)
      for (const event of events) {
        element.removeEventListener(event, update)
      }
    }
    resizeObserver?.disconnect()
  }
}

/** Measure containing-block scroll/origin offset and visible clip scrollport for `position: fixed`. */
export function useInlineChatFloatingSurfaceMetrics(
  resolvedContainer: HTMLElement | null
): InlineChatFloatingSurfaceMetrics {
  const [measured, setMeasured] = useState<{
    readonly container: HTMLElement | null
    readonly metrics: InlineChatFloatingSurfaceMetrics
  }>({ container: null, metrics: DEFAULT_SURFACE_METRICS })

  useLayoutEffect(() => {
    const containingBlock = findFixedContainingBlock(resolvedContainer)
    if (!containingBlock || !resolvedContainer) {
      return undefined
    }

    const updateMetrics = (): void => {
      const nextMetrics = measureInlineChatFloatingSurfaceMetrics(resolvedContainer)
      setMeasured((previous) =>
        previous.container === resolvedContainer &&
        areSurfaceMetricsEqual(previous.metrics, nextMetrics)
          ? previous
          : { container: resolvedContainer, metrics: nextMetrics }
      )
    }

    updateMetrics()
    return observeFloatingSurface(containingBlock, updateMetrics)
  }, [resolvedContainer])

  return measured.container === resolvedContainer ? measured.metrics : DEFAULT_SURFACE_METRICS
}
