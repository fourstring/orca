import {
  isDetachedSurfaceKind,
  isWindowSlotKey,
  type DetachedSurfaceKind,
  type DetachedSurfaceSpec,
  type WindowBoundsRect,
  type WindowSlotKey
} from '../../../shared/multi-window/window-descriptor-types'

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Ensures `slotKey` matches `surfaceKind` and never aliases `'primary'` or another surface kind. */
export function isCoherentDetachedSurfaceSlot(
  slotKey: WindowSlotKey,
  surfaceKind: DetachedSurfaceKind
): boolean {
  if (slotKey === 'primary') {
    return false
  }
  return surfaceKind === 'right-sidebar'
    ? slotKey === 'right-sidebar'
    : slotKey.startsWith(`${surfaceKind}:`) && slotKey.length > surfaceKind.length + 1
}

function sanitizePreferredBounds(raw: unknown): Partial<WindowBoundsRect> | undefined {
  if (!isPlainRecord(raw)) {
    return undefined
  }
  const out: Partial<WindowBoundsRect> = {}
  for (const key of ['x', 'y', 'width', 'height'] as const) {
    const value = raw[key]
    const valid =
      typeof value === 'number' &&
      Number.isFinite(value) &&
      (key === 'x' || key === 'y' || value > 0)
    if (valid) {
      out[key] = Math.round(value)
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function normalizeDetachedSurfaceSpec(raw: unknown): DetachedSurfaceSpec | null {
  if (
    !isPlainRecord(raw) ||
    !isWindowSlotKey(raw.slotKey) ||
    !isDetachedSurfaceKind(raw.surfaceKind) ||
    !isCoherentDetachedSurfaceSlot(raw.slotKey, raw.surfaceKind)
  ) {
    return null
  }
  const preferredBounds = sanitizePreferredBounds(raw.preferredBounds)
  const initialWorktreeId = nonEmptyString(raw.initialWorktreeId)
  const initialExecutionHostId = nonEmptyString(raw.initialExecutionHostId)
  return {
    slotKey: raw.slotKey,
    surfaceKind: raw.surfaceKind,
    ...(initialWorktreeId ? { initialWorktreeId } : {}),
    ...(initialExecutionHostId ? { initialExecutionHostId } : {}),
    ...(preferredBounds ? { preferredBounds } : {})
  }
}
