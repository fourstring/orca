import { screen, type BrowserWindow } from 'electron'
import type { WindowBoundsRect } from '../../../shared/multi-window/window-descriptor-types'
import { rectHasVisibleAreaOnAnyDisplay } from '../presentation/window-bounds-validation'
import {
  AUXILIARY_WINDOW_MIN_HEIGHT,
  AUXILIARY_WINDOW_MIN_WIDTH,
  computeFreshRightSidebarDetachBounds,
  FALLBACK_AUXILIARY_WORK_AREA,
  isWaylandSession,
  roundWindowBoundsRect,
  type ResolvedAuxiliaryWindowBounds
} from './auxiliary-window-bounds-geometry'
import { windowRegistry } from './managed-window-registry'

function readDisplayWorkArea(bounds?: WindowBoundsRect): WindowBoundsRect | null {
  try {
    return (bounds ? screen.getDisplayMatching(bounds) : screen.getPrimaryDisplay()).workArea
  } catch {
    try {
      return screen.getPrimaryDisplay().workArea
    } catch {
      return bounds ? null : FALLBACK_AUXILIARY_WORK_AREA
    }
  }
}

function readPrimaryWindowDisplayContext(primaryWindow: BrowserWindow | null): {
  primaryWindowBounds: WindowBoundsRect | null
  primaryDisplayWorkArea: WindowBoundsRect
} {
  const fallbackWorkArea = readDisplayWorkArea() ?? FALLBACK_AUXILIARY_WORK_AREA
  if (!primaryWindow || primaryWindow.isDestroyed() || primaryWindow.isMinimized()) {
    return { primaryWindowBounds: null, primaryDisplayWorkArea: fallbackWorkArea }
  }
  try {
    const bounds = roundWindowBoundsRect(primaryWindow.getBounds())
    const visible = rectHasVisibleAreaOnAnyDisplay(
      bounds,
      Math.min(bounds.width, AUXILIARY_WINDOW_MIN_WIDTH) / 2,
      Math.min(bounds.height, AUXILIARY_WINDOW_MIN_HEIGHT) / 2
    )
    if (
      bounds.width < AUXILIARY_WINDOW_MIN_WIDTH ||
      bounds.height < AUXILIARY_WINDOW_MIN_HEIGHT ||
      !visible
    ) {
      return { primaryWindowBounds: null, primaryDisplayWorkArea: fallbackWorkArea }
    }
    return {
      primaryWindowBounds: bounds,
      primaryDisplayWorkArea: readDisplayWorkArea(bounds) ?? fallbackWorkArea
    }
  } catch {
    return { primaryWindowBounds: null, primaryDisplayWorkArea: fallbackWorkArea }
  }
}

export function resolveFreshRightSidebarWindowBounds(
  args: {
    primaryWindow?: BrowserWindow | null
    minWidth?: number
    minHeight?: number
    env?: NodeJS.ProcessEnv
  } = {}
): ResolvedAuxiliaryWindowBounds {
  const { primaryWindowBounds, primaryDisplayWorkArea } = readPrimaryWindowDisplayContext(
    args.primaryWindow !== undefined ? args.primaryWindow : windowRegistry.getPrimaryWindow()
  )
  return computeFreshRightSidebarDetachBounds({
    primaryWindowBounds,
    primaryDisplayWorkArea,
    wayland: isWaylandSession(args.env),
    minWidth: args.minWidth,
    minHeight: args.minHeight
  })
}
