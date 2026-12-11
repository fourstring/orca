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

export function clampInlineChatFloatingGeometry(
  geometry: InlineChatFloatingGeometry,
  viewport?: InlineChatFloatingViewport
): InlineChatFloatingGeometry {
  const maxWidth =
    viewport && viewport.width > 0
      ? Math.max(
          MIN_INLINE_CHAT_FLOATING_WIDTH,
          Math.floor(viewport.width * MAX_INLINE_CHAT_VIEWPORT_RATIO)
        )
      : Number.POSITIVE_INFINITY
  const maxHeight =
    viewport && viewport.height > 0
      ? Math.max(
          MIN_INLINE_CHAT_FLOATING_HEIGHT,
          Math.floor(viewport.height * MAX_INLINE_CHAT_VIEWPORT_RATIO)
        )
      : Number.POSITIVE_INFINITY
  const width = Math.round(
    Math.min(maxWidth, Math.max(MIN_INLINE_CHAT_FLOATING_WIDTH, geometry.width))
  )
  const height = Math.round(
    Math.min(maxHeight, Math.max(MIN_INLINE_CHAT_FLOATING_HEIGHT, geometry.height))
  )
  let x = geometry.x
  let y = geometry.y
  if (x !== null) {
    const maxX = viewport && viewport.width > 0 ? Math.max(0, viewport.width - width) : x
    x = Math.round(Math.min(maxX, Math.max(0, x)))
  }
  if (y !== null) {
    const maxY = viewport && viewport.height > 0 ? Math.max(0, viewport.height - height) : y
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
