import { app, screen, type BrowserWindow, type Event } from 'electron'
import type {
  AuxiliaryWindowChromeState,
  WindowBoundsRect,
  WindowSlotKey
} from '../../../shared/multi-window/window-descriptor-types'
import type { NativeSettingsProjection } from '../../core-desktop/native-settings-projection'
import { setMultiWindowIpcHandlers } from '../../ipc/register-multi-window-ipc'
import { rectHasVisibleAreaOnAnyDisplay } from '../presentation/window-bounds-validation'
import {
  AUXILIARY_WINDOW_MIN_HEIGHT,
  AUXILIARY_WINDOW_MIN_WIDTH,
  clampAuxiliaryBoundsIntoWorkArea,
  computeExpandedAuxiliaryContentBounds,
  computeResolvedAuxiliaryWindowBounds,
  DEFAULT_AUXILIARY_WINDOW_HEIGHT,
  DEFAULT_AUXILIARY_WINDOW_WIDTH,
  FALLBACK_AUXILIARY_WORK_AREA,
  isWaylandSession,
  roundWindowBoundsRect,
  type ResolvedAuxiliaryWindowBounds
} from './auxiliary-window-bounds-geometry'
import { windowRegistry } from './managed-window-registry'

export {
  AUXILIARY_WINDOW_MIN_HEIGHT,
  AUXILIARY_WINDOW_MIN_WIDTH,
  clampAuxiliaryBoundsIntoWorkArea,
  computeExpandedAuxiliaryContentBounds,
  DEFAULT_AUXILIARY_WINDOW_HEIGHT,
  DEFAULT_AUXILIARY_WINDOW_WIDTH,
  isWaylandSession,
  roundWindowBoundsRect,
  type ResolvedAuxiliaryWindowBounds
}

const BOUNDS_SAVE_DEBOUNCE_MS = 500

export type TrackAuxiliaryWindowBoundsHandle = {
  freezeBounds: () => void
  resumeBoundsPersistence: () => void
  dispose: () => void
}

type TrackedEntry = {
  readonly window: BrowserWindow
  readonly minWidth: number
  readonly minHeight: number
  readonly env: NodeJS.ProcessEnv
}

const trackedAuxiliaryWindows = new Set<TrackedEntry>()
let displayListenersInstalled = false

function readWorkArea(bounds?: WindowBoundsRect): WindowBoundsRect | null {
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

function hasVisibleArea(rect: WindowBoundsRect, minWidth: number, minHeight: number): boolean {
  return rectHasVisibleAreaOnAnyDisplay(
    rect,
    Math.min(rect.width, minWidth) / 2,
    Math.min(rect.height, minHeight) / 2
  )
}

export function resolveAuxiliaryWindowBounds(args: {
  slotKey: WindowSlotKey
  nativeSettings: NativeSettingsProjection | null
  preferredBounds?: Partial<WindowBoundsRect>
  minWidth?: number
  minHeight?: number
  defaultWidth?: number
  defaultHeight?: number
  env?: NodeJS.ProcessEnv
}): ResolvedAuxiliaryWindowBounds {
  const savedSlot = args.nativeSettings?.getUI().auxiliaryWindows?.[args.slotKey]
  return computeResolvedAuxiliaryWindowBounds({
    rawSavedBounds: savedSlot?.windowBounds,
    maximized: savedSlot?.windowMaximized === true,
    preferredBounds: args.preferredBounds,
    minWidth: args.minWidth ?? AUXILIARY_WINDOW_MIN_WIDTH,
    minHeight: args.minHeight ?? AUXILIARY_WINDOW_MIN_HEIGHT,
    defaultWidth: args.defaultWidth ?? DEFAULT_AUXILIARY_WINDOW_WIDTH,
    defaultHeight: args.defaultHeight ?? DEFAULT_AUXILIARY_WINDOW_HEIGHT,
    wayland: isWaylandSession(args.env),
    primaryWorkArea: readWorkArea() ?? FALLBACK_AUXILIARY_WORK_AREA,
    getMatchingWorkArea: readWorkArea,
    hasVisibleArea
  })
}

function handleDisplayTopologyChanged(): void {
  const primaryWorkArea = readWorkArea() ?? FALLBACK_AUXILIARY_WORK_AREA
  for (const entry of Array.from(trackedAuxiliaryWindows)) {
    if (
      isWaylandSession(entry.env) ||
      entry.window.isDestroyed() ||
      entry.window.isMinimized() ||
      entry.window.isFullScreen()
    ) {
      continue
    }
    const bounds = entry.window.getBounds()
    if (!hasVisibleArea(bounds, entry.minWidth, entry.minHeight)) {
      entry.window.setBounds(
        clampAuxiliaryBoundsIntoWorkArea(bounds, primaryWorkArea, entry.minWidth, entry.minHeight)
      )
    }
  }
}

function syncDisplayListeners(): void {
  const shouldListen = trackedAuxiliaryWindows.size > 0
  if (shouldListen === displayListenersInstalled) {
    return
  }
  const op = shouldListen ? screen?.on?.bind(screen) : screen?.removeListener?.bind(screen)
  if (op) {
    op('display-removed', handleDisplayTopologyChanged)
    op('display-metrics-changed', handleDisplayTopologyChanged)
    displayListenersInstalled = shouldListen
  }
}

function persistSlotBoundsPatch(
  nativeSettings: NativeSettingsProjection | null,
  slotKey: WindowSlotKey,
  patch: Pick<AuxiliaryWindowChromeState, 'windowBounds' | 'windowMaximized'>
): void {
  if (!nativeSettings || slotKey === 'primary') {
    return
  }
  const currentMap = nativeSettings.getUI().auxiliaryWindows ?? {}
  void nativeSettings.requestCoreWrite({
    kind: 'ui',
    updates: {
      auxiliaryWindows: { ...currentMap, [slotKey]: { ...currentMap[slotKey], ...patch } }
    }
  })
}

export function trackAuxiliaryWindowBounds(args: {
  slotKey: WindowSlotKey
  window: BrowserWindow
  nativeSettings: NativeSettingsProjection | null
  minWidth?: number
  minHeight?: number
  isClosing?: () => boolean
  env?: NodeJS.ProcessEnv
}): TrackAuxiliaryWindowBoundsHandle {
  const { slotKey, window, nativeSettings, isClosing, env = process.env } = args
  const minWidth = args.minWidth ?? AUXILIARY_WINDOW_MIN_WIDTH
  const minHeight = args.minHeight ?? AUXILIARY_WINDOW_MIN_HEIGHT
  let boundsTimer: ReturnType<typeof setTimeout> | null = null
  let frozen = false
  const canPersist = (): boolean => !frozen && !isClosing?.() && !window.isDestroyed()
  const clearTimer = (): void => {
    if (boundsTimer) {
      clearTimeout(boundsTimer)
      boundsTimer = null
    }
  }
  const persistBounds = (): void => {
    const bounds = window.getBounds()
    if (bounds.width < minWidth || bounds.height < minHeight) {
      persistSlotBoundsPatch(nativeSettings, slotKey, { windowMaximized: false })
      return
    }
    const windowBounds: WindowBoundsRect = isWaylandSession(env)
      ? { x: 0, y: 0, width: bounds.width, height: bounds.height }
      : { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
    persistSlotBoundsPatch(nativeSettings, slotKey, { windowMaximized: false, windowBounds })
  }
  const scheduleBoundsSave = (): void => {
    clearTimer()
    boundsTimer = setTimeout(() => {
      boundsTimer = null
      // Win32 emits iconic (-32000, -32000, 160, 28) bounds on minimize; never overwrite saved state.
      if (!canPersist() || window.isMinimized() || window.isFullScreen()) {
        return
      }
      if (window.isMaximized()) {
        persistSlotBoundsPatch(nativeSettings, slotKey, { windowMaximized: true })
      } else {
        persistBounds()
      }
    }, BOUNDS_SAVE_DEBOUNCE_MS)
  }
  const onMaximize = (): void => {
    if (canPersist()) {
      persistSlotBoundsPatch(nativeSettings, slotKey, { windowMaximized: true })
    }
  }
  const onUnmaximize = (): void => {
    if (canPersist() && !window.isMinimized() && !window.isFullScreen()) {
      persistBounds()
    }
  }
  const freezeBounds = (event?: Event): void => {
    if (!event?.defaultPrevented) {
      frozen = true
      clearTimer()
    }
  }

  const entry: TrackedEntry = { window, minWidth, minHeight, env }
  trackedAuxiliaryWindows.add(entry)
  syncDisplayListeners()
  window.on('resize', scheduleBoundsSave)
  window.on('move', scheduleBoundsSave)
  window.on('maximize', onMaximize)
  window.on('unmaximize', onUnmaximize)
  app.on('before-quit', freezeBounds)

  let disposed = false
  return {
    freezeBounds: () => freezeBounds(),
    resumeBoundsPersistence: () => {
      frozen = false
    },
    dispose: () => {
      if (disposed) {
        return
      }
      disposed = true
      clearTimer()
      app.removeListener('before-quit', freezeBounds)
      if (!window.isDestroyed()) {
        window.removeListener('resize', scheduleBoundsSave)
        window.removeListener('move', scheduleBoundsSave)
        window.removeListener('maximize', onMaximize)
        window.removeListener('unmaximize', onUnmaximize)
      }
      trackedAuxiliaryWindows.delete(entry)
      syncDisplayListeners()
    }
  }
}

export function requestAuxiliaryContentWidth(
  window: BrowserWindow,
  requestedMinWidth: number,
  env: NodeJS.ProcessEnv = process.env
): void {
  if (
    window.isDestroyed() ||
    window.isMinimized() ||
    window.isMaximized() ||
    window.isFullScreen()
  ) {
    return
  }
  const bounds = window.getBounds()
  const expansion = computeExpandedAuxiliaryContentBounds(
    bounds,
    requestedMinWidth,
    readWorkArea(bounds),
    isWaylandSession(env)
  )
  if (!expansion) {
    return
  }
  if (expansion.nextBounds) {
    window.setBounds(expansion.nextBounds)
    return
  }
  window.setSize(expansion.nextWidth, bounds.height)
}

export function installAuxiliaryContentWidthHandler(): () => void {
  return setMultiWindowIpcHandlers({
    requestAuxiliaryContentWidth: (event, minWidth) => {
      const record = windowRegistry.fromSender(event.sender)
      if (record?.role !== 'auxiliary-workbench' || record.window.isDestroyed()) {
        return
      }
      requestAuxiliaryContentWidth(record.window, minWidth)
    }
  })
}
