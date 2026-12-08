import { randomUUID } from 'node:crypto'
import { app, type BrowserWindow, type Event } from 'electron'
import { ORCA_MULTI_WINDOW_ENABLED } from '../../../shared/multi-window/multi-window-switch'
import * as windowTypes from '../../../shared/multi-window/window-descriptor-types'
import type { NativeSettingsProjection } from '../../core-desktop/native-settings-projection'
import { setMultiWindowIpcHandlers } from '../../ipc/register-multi-window-ipc'
import * as activation from '../activation/foreground-activation-policy'
import { resolveAppIconPathAsync } from '../desktop-integration/resolve-app-icon-path-async'
import {
  auxiliaryCloseCoordinator,
  configureAuxiliaryCloseCoordinatorRuntime
} from './auxiliary-close-coordinator'
import {
  isCoherentDetachedSurfaceSlot,
  normalizeDetachedSurfaceSpec
} from './auxiliary-surface-slot-validation'
import type { ResolvedAuxiliaryWindowBounds } from './auxiliary-window-bounds-geometry'
import { installAuxiliaryRenderProcessGoneRecovery } from './auxiliary-window-crash-recovery'
import { resolveFreshRightSidebarWindowBounds } from './auxiliary-fresh-detach-bounds'
import * as factory from './managed-window-factory'
import { windowRegistry } from './managed-window-registry'
import { setAuxiliaryRequestCloseHandler } from './register-routed-window-chrome-ipc'

export {
  installAuxiliaryRenderProcessGoneRecovery,
  isCoherentDetachedSurfaceSlot,
  normalizeDetachedSurfaceSpec
}

export type DetachSurfaceResult = {
  ok: boolean
  windowId?: windowTypes.OrcaWindowId
  reason?: string
}

let activeNativeSettings: NativeSettingsProjection | null = null
let activeIsAppQuitting: () => boolean = () => false
let unregisterMultiWindowHandlers: (() => void) | null = null
let unregisterAuxiliaryCloseRequest: (() => void) | null = null
let beforeQuitHookInstalled = false
const inFlightDetachBySlot = new Map<windowTypes.WindowSlotKey, Promise<DetachSurfaceResult>>()

export function notifyAuxiliaryQuitAborted(): void {
  auxiliaryCloseCoordinator.dispatch({ type: 'quit-aborted' })
}

function hasLivePrimaryWindow(): boolean {
  const primary = windowRegistry.getPrimaryWindow()
  return primary !== null && !primary.isDestroyed()
}

function spawnDetachedSurfaceWindow(
  spec: windowTypes.DetachedSurfaceSpec,
  nativeSettings: NativeSettingsProjection | null,
  iconPath: string,
  revealMode: factory.AuxiliaryWindowRevealMode,
  isAppQuitting: () => boolean,
  initialBoundsOverride?: ResolvedAuxiliaryWindowBounds
): factory.CreatedAuxiliaryWorkbenchWindow {
  const created = factory.createAuxiliaryWorkbenchWindow({
    windowId: `win_${randomUUID().slice(0, 12)}`,
    slotKey: spec.slotKey,
    surfaceKind: spec.surfaceKind,
    nativeSettings,
    icon: iconPath,
    preferredBounds: spec.preferredBounds,
    initialBoundsOverride,
    revealMode
  })
  installAuxiliaryRenderProcessGoneRecovery(created.window, spec.slotKey, {
    isAppQuitting,
    closeState: created.closeState
  })
  auxiliaryCloseCoordinator.trackAuxiliaryWindow(created)
  return created
}

export async function detachSurface(
  rawSpec: windowTypes.DetachedSurfaceSpec,
  options?: { nativeSettings?: NativeSettingsProjection | null; isAppQuitting?: () => boolean }
): Promise<DetachSurfaceResult> {
  if (!ORCA_MULTI_WINDOW_ENABLED) {
    return { ok: false, reason: 'multi_window_disabled' }
  }
  const spec = normalizeDetachedSurfaceSpec(rawSpec)
  if (!spec) {
    return { ok: false, reason: 'invalid_spec' }
  }
  if (!hasLivePrimaryWindow()) {
    return { ok: false, reason: 'primary_window_unavailable' }
  }

  const existingWindow = windowRegistry.getWindowBySlot(spec.slotKey)
  const existingRecord = existingWindow
    ? windowRegistry.getRecordByBrowserWindowId(existingWindow.id)
    : null
  if (existingWindow && existingRecord && !existingWindow.isDestroyed()) {
    if (!activation.isWindowlessLaunch()) {
      if (existingWindow.isMinimized() && !activation.isBackgroundLaunch()) {
        existingWindow.restore()
      }
      activation.showWindowWithoutStealingFocus(existingWindow)
    }
    return { ok: true, windowId: existingRecord.windowId }
  }

  const inFlight = inFlightDetachBySlot.get(spec.slotKey)
  if (inFlight) {
    return inFlight
  }

  const nativeSettings = options?.nativeSettings ?? activeNativeSettings
  const isAppQuitting = options?.isAppQuitting ?? activeIsAppQuitting
  if (isAppQuitting()) {
    return { ok: false, reason: 'app_quitting' }
  }

  const detachPromise = (async (): Promise<DetachSurfaceResult> => {
    const freshCompactBounds =
      spec.surfaceKind === 'right-sidebar' && !spec.preferredBounds
        ? resolveFreshRightSidebarWindowBounds({
            primaryWindow: windowRegistry.getPrimaryWindow()
          })
        : null
    if (nativeSettings) {
      const ui = nativeSettings.getUI()
      const currentDetached = ui.detachedWindows ?? {}
      const currentAux = ui.auxiliaryWindows ?? {}
      const { rightSidebarWidth: _staleSidebarWidth, ...restSlotUI } =
        currentAux[spec.slotKey] ?? {}
      await nativeSettings.requestCoreWrite({
        kind: 'ui',
        updates: {
          detachedWindows: { ...currentDetached, [spec.slotKey]: spec },
          ...(freshCompactBounds
            ? {
                auxiliaryWindows: {
                  ...currentAux,
                  [spec.slotKey]: {
                    ...restSlotUI,
                    windowBounds: {
                      x: freshCompactBounds.x ?? 0,
                      y: freshCompactBounds.y ?? 0,
                      width: freshCompactBounds.width,
                      height: freshCompactBounds.height
                    },
                    windowMaximized: false
                  }
                }
              }
            : {})
        }
      })
    }
    const iconPath = await resolveAppIconPathAsync(nativeSettings?.getSettings().appIcon)
    if (isAppQuitting()) {
      return { ok: false, reason: 'app_quitting' }
    }
    if (!hasLivePrimaryWindow()) {
      return { ok: false, reason: 'primary_window_unavailable' }
    }
    const created = spawnDetachedSurfaceWindow(
      spec,
      nativeSettings,
      iconPath,
      'focus-safe',
      isAppQuitting,
      freshCompactBounds ?? undefined
    )
    return { ok: true, windowId: created.windowId }
  })()

  inFlightDetachBySlot.set(spec.slotKey, detachPromise)
  try {
    return await detachPromise
  } finally {
    if (inFlightDetachBySlot.get(spec.slotKey) === detachPromise) {
      inFlightDetachBySlot.delete(spec.slotKey)
    }
  }
}

export async function restorePersistedDetachedSurfaces(
  primaryWindow: BrowserWindow,
  nativeSettings: NativeSettingsProjection | null,
  isAppQuitting: () => boolean = activeIsAppQuitting
): Promise<factory.CreatedAuxiliaryWorkbenchWindow[]> {
  if (
    !ORCA_MULTI_WINDOW_ENABLED ||
    !nativeSettings ||
    primaryWindow.isDestroyed() ||
    isAppQuitting()
  ) {
    return []
  }
  const iconPath = await resolveAppIconPathAsync(nativeSettings.getSettings().appIcon)
  if (!ORCA_MULTI_WINDOW_ENABLED || primaryWindow.isDestroyed() || isAppQuitting()) {
    return []
  }
  const persisted = nativeSettings.getUI().detachedWindows
  if (!persisted || typeof persisted !== 'object' || Array.isArray(persisted)) {
    return []
  }
  const restored: factory.CreatedAuxiliaryWorkbenchWindow[] = []
  for (const [slotKey, rawSpec] of Object.entries(persisted)) {
    if (
      !windowTypes.isWindowSlotKey(slotKey) ||
      slotKey === 'primary' ||
      !rawSpec ||
      typeof rawSpec !== 'object' ||
      Array.isArray(rawSpec)
    ) {
      continue
    }
    const spec = normalizeDetachedSurfaceSpec({ ...rawSpec, slotKey })
    if (
      !spec ||
      windowRegistry.getWindowBySlot(spec.slotKey) ||
      inFlightDetachBySlot.has(slotKey)
    ) {
      continue
    }
    restored.push(
      spawnDetachedSurfaceWindow(spec, nativeSettings, iconPath, 'inactive', isAppQuitting)
    )
  }
  return restored
}

/** Binds multi-window detach IPC and schedules cold-start / recreated primary-window restore. */
export function attachPrimaryWindowDetachedSurfaceLifecycle(
  primaryWindow: BrowserWindow,
  nativeSettings: NativeSettingsProjection | null,
  isAppQuitting: () => boolean = () => false
): void {
  if (!ORCA_MULTI_WINDOW_ENABLED) {
    return
  }
  activeNativeSettings = nativeSettings
  activeIsAppQuitting = isAppQuitting
  configureAuxiliaryCloseCoordinatorRuntime({
    getNativeSettings: () => activeNativeSettings,
    isAppQuitting: () => activeIsAppQuitting(),
    isWindowlessLaunch: () => activation.isWindowlessLaunch()
  })
  unregisterAuxiliaryCloseRequest ??= setAuxiliaryRequestCloseHandler((record) =>
    auxiliaryCloseCoordinator.requestAuxiliaryWindowClose(record.slotKey)
  )
  unregisterMultiWindowHandlers ??= setMultiWindowIpcHandlers({
    detachSurface: (_event, spec) => detachSurface(spec),
    requestRedock: (_event, slotKey) => auxiliaryCloseCoordinator.requestRedock(slotKey),
    confirmAuxiliaryClose: (_event, slotKey) =>
      auxiliaryCloseCoordinator.confirmAuxiliaryStage(slotKey)
  })
  if (!beforeQuitHookInstalled) {
    beforeQuitHookInstalled = true
    app.on('before-quit', (event: Event) => {
      if (!event.defaultPrevented) {
        auxiliaryCloseCoordinator.dispatch({ type: 'global-quit-started' })
      }
    })
  }

  const contents = primaryWindow.webContents
  let settled = false
  const cleanup = (): void => {
    if (!primaryWindow.isDestroyed()) {
      primaryWindow.removeListener('ready-to-show', restoreOnce)
      primaryWindow.removeListener('closed', cleanup)
    }
    if (!contents.isDestroyed()) {
      contents.removeListener('did-finish-load', restoreOnce)
    }
  }
  const restoreOnce = (): void => {
    if (settled) {
      return
    }
    settled = true
    cleanup()
    void restorePersistedDetachedSurfaces(primaryWindow, nativeSettings, isAppQuitting).catch(
      (err) => console.error('[multi-window] Failed to restore detached surfaces:', err)
    )
  }

  primaryWindow.once('closed', cleanup)
  primaryWindow.once('ready-to-show', restoreOnce)
  if (activation.isWindowlessLaunch()) {
    // Headless/background runs may not emit ready-to-show; restore once primary finishes loading.
    contents.once('did-finish-load', restoreOnce)
  } else if (primaryWindow.isVisible()) {
    setImmediate(restoreOnce)
  }
}
