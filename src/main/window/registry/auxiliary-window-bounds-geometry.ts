import { normalizeWindowBoundsRect } from '../../../shared/multi-window/auxiliary-window-ui-normalization'
import type { WindowBoundsRect } from '../../../shared/multi-window/window-descriptor-types'

export const AUXILIARY_WINDOW_MIN_WIDTH = 220
export const AUXILIARY_WINDOW_MIN_HEIGHT = 360
export const DEFAULT_AUXILIARY_WINDOW_WIDTH = 480
export const DEFAULT_AUXILIARY_WINDOW_HEIGHT = 800
export const FALLBACK_AUXILIARY_WORK_AREA: WindowBoundsRect = {
  x: 0,
  y: 0,
  width: 1200,
  height: 800
}

export type ResolvedAuxiliaryWindowBounds = {
  width: number
  height: number
  x?: number
  y?: number
  maximized: boolean
}

export function clampCoordinate(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max))
}

export function isWaylandSession(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.WAYLAND_DISPLAY) || env.XDG_SESSION_TYPE === 'wayland'
}

export function roundWindowBoundsRect(rect: WindowBoundsRect): WindowBoundsRect {
  return {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height)
  }
}

export function clampAuxiliaryBoundsIntoWorkArea(
  bounds: WindowBoundsRect,
  workArea: WindowBoundsRect,
  minWidth = AUXILIARY_WINDOW_MIN_WIDTH,
  minHeight = AUXILIARY_WINDOW_MIN_HEIGHT
): WindowBoundsRect {
  const maxW = Math.max(1, Math.floor(workArea.width))
  const maxH = Math.max(1, Math.floor(workArea.height))
  const width = clampCoordinate(Math.round(bounds.width), Math.min(minWidth, maxW), maxW)
  const height = clampCoordinate(Math.round(bounds.height), Math.min(minHeight, maxH), maxH)
  return {
    x: Math.round(clampCoordinate(bounds.x, workArea.x, workArea.x + workArea.width - width)),
    y: Math.round(clampCoordinate(bounds.y, workArea.y, workArea.y + workArea.height - height)),
    width,
    height
  }
}

export function computeExpandedAuxiliaryContentBounds(
  bounds: WindowBoundsRect,
  requestedMinWidth: number,
  workArea: WindowBoundsRect | null,
  wayland: boolean
): { nextWidth: number; nextBounds: WindowBoundsRect | null } | null {
  if (!Number.isFinite(requestedMinWidth) || requestedMinWidth <= 0) {
    return null
  }
  const desired = Math.round(requestedMinWidth)
  const targetWidth = workArea ? Math.min(desired, Math.floor(workArea.width)) : desired
  if (targetWidth <= 0 || bounds.width >= targetWidth) {
    return null
  }
  if (wayland || !workArea) {
    return { nextWidth: targetWidth, nextBounds: null }
  }
  const x = Math.round(
    clampCoordinate(bounds.x, workArea.x, workArea.x + workArea.width - targetWidth)
  )
  return {
    nextWidth: targetWidth,
    nextBounds: { x, y: bounds.y, width: targetWidth, height: bounds.height }
  }
}

export function computeResolvedAuxiliaryWindowBounds(args: {
  rawSavedBounds: unknown
  maximized: boolean
  preferredBounds?: Partial<WindowBoundsRect>
  minWidth: number
  minHeight: number
  defaultWidth: number
  defaultHeight: number
  wayland: boolean
  primaryWorkArea: WindowBoundsRect
  getMatchingWorkArea: (bounds: WindowBoundsRect) => WindowBoundsRect | null
  hasVisibleArea: (rect: WindowBoundsRect, minWidth: number, minHeight: number) => boolean
}): ResolvedAuxiliaryWindowBounds {
  const {
    maximized,
    preferredBounds: pref,
    minWidth: minW,
    minHeight: minH,
    defaultWidth,
    defaultHeight,
    wayland,
    primaryWorkArea,
    getMatchingWorkArea,
    hasVisibleArea
  } = args
  const rawSaved = normalizeWindowBoundsRect(args.rawSavedBounds)

  if (rawSaved && rawSaved.width >= minW && rawSaved.height >= minH) {
    const roundedSaved = roundWindowBoundsRect(rawSaved)
    if (wayland) {
      // Wayland forbids global client placement; honor persisted size without rejecting (0, 0).
      const { width, height } = clampAuxiliaryBoundsIntoWorkArea(
        roundedSaved,
        primaryWorkArea,
        minW,
        minH
      )
      return { width, height, maximized }
    }
    const resolved = hasVisibleArea(roundedSaved, minW, minH)
      ? roundedSaved
      : clampAuxiliaryBoundsIntoWorkArea(roundedSaved, primaryWorkArea, minW, minH)
    return { ...resolved, maximized }
  }

  const requestedWidth = pref?.width ?? defaultWidth
  const requestedHeight = pref?.height ?? defaultHeight
  const prefX = pref?.x
  const prefY = pref?.y

  if (
    !wayland &&
    typeof prefX === 'number' &&
    Number.isFinite(prefX) &&
    typeof prefY === 'number' &&
    Number.isFinite(prefY)
  ) {
    const probeRect: WindowBoundsRect = {
      x: Math.round(prefX),
      y: Math.round(prefY),
      width: Math.max(1, Math.round(requestedWidth)),
      height: Math.max(1, Math.round(requestedHeight))
    }
    const targetWorkArea = getMatchingWorkArea(probeRect) ?? primaryWorkArea
    const { width, height } = clampAuxiliaryBoundsIntoWorkArea(
      { x: targetWorkArea.x, y: targetWorkArea.y, width: requestedWidth, height: requestedHeight },
      targetWorkArea,
      minW,
      minH
    )
    const candidate: WindowBoundsRect = { x: probeRect.x, y: probeRect.y, width, height }
    if (hasVisibleArea(candidate, minW, minH)) {
      return { ...candidate, maximized }
    }
  }

  const { width, height } = clampAuxiliaryBoundsIntoWorkArea(
    { x: primaryWorkArea.x, y: primaryWorkArea.y, width: requestedWidth, height: requestedHeight },
    primaryWorkArea,
    minW,
    minH
  )
  return { width, height, maximized }
}
