export const DEFAULT_INLINE_CHAT_FLOATING_WIDTH = 420
export const DEFAULT_INLINE_CHAT_FLOATING_HEIGHT = 460
export const MIN_INLINE_CHAT_FLOATING_WIDTH = 320
export const MIN_INLINE_CHAT_FLOATING_HEIGHT = 280
export const MAX_INLINE_CHAT_VIEWPORT_RATIO = 0.85

const FLOATING_SIZE_STORAGE_KEY = 'orca.inlineChat.floatingGeometry.v1'

export type InlineChatFloatingGeometry = {
  width: number
  height: number
  x: number | null
  y: number | null
}

export type InlineChatFloatingViewport = {
  width: number
  height: number
}

function finiteOrDefault(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback
}

export function clampInlineChatFloatingGeometry(
  geometry: InlineChatFloatingGeometry,
  viewport?: InlineChatFloatingViewport
): InlineChatFloatingGeometry {
  const hasViewportWidth =
    viewport !== undefined && Number.isFinite(viewport.width) && viewport.width > 0
  const hasViewportHeight =
    viewport !== undefined && Number.isFinite(viewport.height) && viewport.height > 0
  const maxWidth = hasViewportWidth
    ? Math.max(
        MIN_INLINE_CHAT_FLOATING_WIDTH,
        Math.floor(viewport.width * MAX_INLINE_CHAT_VIEWPORT_RATIO)
      )
    : Number.POSITIVE_INFINITY
  const maxHeight = hasViewportHeight
    ? Math.max(
        MIN_INLINE_CHAT_FLOATING_HEIGHT,
        Math.floor(viewport.height * MAX_INLINE_CHAT_VIEWPORT_RATIO)
      )
    : Number.POSITIVE_INFINITY
  const rawWidth = finiteOrDefault(geometry.width, DEFAULT_INLINE_CHAT_FLOATING_WIDTH)
  const rawHeight = finiteOrDefault(geometry.height, DEFAULT_INLINE_CHAT_FLOATING_HEIGHT)
  const width = Math.round(Math.min(maxWidth, Math.max(MIN_INLINE_CHAT_FLOATING_WIDTH, rawWidth)))
  const height = Math.round(
    Math.min(maxHeight, Math.max(MIN_INLINE_CHAT_FLOATING_HEIGHT, rawHeight))
  )
  let x: number | null = geometry.x !== null && Number.isFinite(geometry.x) ? geometry.x : null
  let y: number | null = geometry.y !== null && Number.isFinite(geometry.y) ? geometry.y : null
  if (x !== null) {
    const maxX = hasViewportWidth ? Math.max(0, viewport.width - width) : x
    x = Math.round(Math.min(maxX, Math.max(0, x)))
  }
  if (y !== null) {
    const maxY = hasViewportHeight ? Math.max(0, viewport.height - height) : y
    y = Math.round(Math.min(maxY, Math.max(0, y)))
  }
  return { width, height, x, y }
}

export function readInitialInlineChatFloatingGeometry(): InlineChatFloatingGeometry {
  const fallback: InlineChatFloatingGeometry = {
    width: DEFAULT_INLINE_CHAT_FLOATING_WIDTH,
    height: DEFAULT_INLINE_CHAT_FLOATING_HEIGHT,
    x: null,
    y: null
  }
  if (typeof window === 'undefined') {
    return fallback
  }
  try {
    const raw = window.localStorage.getItem(FLOATING_SIZE_STORAGE_KEY)
    if (!raw) {
      return fallback
    }
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) {
      return fallback
    }
    const width =
      'width' in parsed && typeof parsed.width === 'number' && Number.isFinite(parsed.width)
        ? parsed.width
        : fallback.width
    const height =
      'height' in parsed && typeof parsed.height === 'number' && Number.isFinite(parsed.height)
        ? parsed.height
        : fallback.height
    return clampInlineChatFloatingGeometry({ width, height, x: null, y: null })
  } catch {
    return fallback
  }
}

export function persistInlineChatFloatingSize(width: number, height: number): void {
  if (typeof window === 'undefined') {
    return
  }
  try {
    window.localStorage.setItem(FLOATING_SIZE_STORAGE_KEY, JSON.stringify({ width, height }))
  } catch {
    // Storage quota or private context errors must never disrupt window resizing.
  }
}
