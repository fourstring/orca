import { BrowserWindow, nativeTheme } from 'electron'
import { release } from 'node:os'
import * as hiddenFramePump from '../../../shared/app-lifecycle/windows/hidden-window-frame-pump'
import * as material from '../../../shared/app-lifecycle/windows/window-material'
import { formatBrowserClientHostIdArgument } from '../../../shared/browser/client-hosting/browser-client-host-id-argument'
import type * as windowTypes from '../../../shared/multi-window/window-descriptor-types'
import { getBrowserClientHostId } from '../../browser/client-hosts/lifecycle/browser-client-host-id'
import type { NativeSettingsProjection } from '../../core-desktop/native-settings-projection'
import { isSignInRequiredByManagedPolicy } from '../../orca-profiles/managed-policy/managed-policy-state'
import { wslHostsWindowArguments } from '../../wsl/host-lifecycle/wsl-host-gate'
import { broadcastWindowTopologyChanged } from '../bus/window-bus-hub'
import { desktopPreloadPath } from '../desktop-bundle-paths'
import { installMainWindowActivityRelay } from '../main-window/main-window-activity'
import { installMacosVisibilityRepaint } from '../main-window/main-window-visual-lifecycle'
import { windowMaterialOptions } from '../presentation/window-material-options'
import { rememberWindowMaterial } from '../presentation/window-material-suppression'
import { installAuxiliaryWebviewSecurity } from '../security/auxiliary-window-webview-security'
import { buildSharedPreloadWindowArguments } from '../shared-preload-window-arguments'
import { stopHiddenWindowFramePumpOnShow } from '../visibility/hidden-window-frame-pump'
import { WEB_CONTENTS_MAX_LISTENERS_PER_EVENT } from '../web-contents-listener-budget'
import {
  createReversibleWindowCloseState,
  type ReversibleWindowCloseState
} from './auxiliary-window-close-state'
import {
  auxiliaryWindowPlatformChromeOptions,
  installAuxiliaryWindowZoomSync,
  loadAuxiliaryWorkbenchWindow,
  revealAuxiliaryWindow,
  type AuxiliaryWindowRevealMode
} from './auxiliary-window-presentation'
import { windowRegistry } from './managed-window-registry'
import * as chromeIpc from './register-routed-window-chrome-ipc'
import * as boundsTracker from './window-bounds-tracker'

export { loadAuxiliaryWorkbenchWindow, type AuxiliaryWindowRevealMode }

type AuxiliaryWindowIdentity = {
  readonly windowId: windowTypes.OrcaWindowId
  readonly slotKey: windowTypes.WindowSlotKey
  readonly surfaceKind: windowTypes.DetachedSurfaceKind
}

export type AuxiliaryWindowAdditionalArgumentsInput = AuxiliaryWindowIdentity & {
  browserClientHostId?: string
  managedDevice?: boolean
  windowMaterial?: material.WindowMaterial
  env?: Readonly<Record<string, string | undefined>>
  platform?: NodeJS.Platform
  buildLayoutOwner?: 'window' | 'main' | undefined
  extraArguments?: readonly string[]
}

export type CreateAuxiliaryWorkbenchWindowOptions = AuxiliaryWindowIdentity & {
  nativeSettings: NativeSettingsProjection | null
  preferredBounds?: Partial<windowTypes.WindowBoundsRect>
  initialBoundsOverride?: boundsTracker.ResolvedAuxiliaryWindowBounds
  title?: string
  icon?: string
  minWidth?: number
  minHeight?: number
  deferLoad?: boolean
  revealMode?: AuxiliaryWindowRevealMode
  isClosing?: () => boolean
  onClosed?: () => void
}

export type CreatedAuxiliaryWorkbenchWindow = AuxiliaryWindowIdentity & {
  readonly window: BrowserWindow
  readonly maximizedOnRestore: boolean
  readonly closeState: ReversibleWindowCloseState
  readonly load: () => void
  readonly freezeBounds: () => void
  readonly resumeBoundsPersistence: () => void
  readonly suspendCloseTeardown: () => void
  readonly resumeAfterAbortedClose: () => void
  readonly dispose: () => void
}

/** Pure argv builder for auxiliary workbench windows; pins `--orca-layout-owner=window` and Windows hidden frame pumping. */
export function buildAuxiliaryWindowAdditionalArguments(
  input: AuxiliaryWindowAdditionalArgumentsInput
): string[] {
  const env = input.env ?? process.env
  const platform = input.platform ?? process.platform
  const winMaterial = input.windowMaterial ?? 'off'
  const hostId = input.browserClientHostId ?? getBrowserClientHostId()
  return [
    formatBrowserClientHostIdArgument(hostId),
    ...(input.managedDevice ? ['--orca-managed-device'] : []),
    ...(winMaterial === 'off' ? [] : [material.formatWindowMaterialArgument(winMaterial)]),
    ...(hiddenFramePump.shouldPumpHiddenWindowFrames(env, platform)
      ? [hiddenFramePump.formatHiddenWindowFramePumpArgument()]
      : []),
    ...buildSharedPreloadWindowArguments({
      buildLayoutOwner: input.buildLayoutOwner,
      layoutOwnerOverride: 'window',
      windowBootstrap: {
        windowId: input.windowId,
        role: 'auxiliary-workbench',
        slotKey: input.slotKey,
        surfaceKind: input.surfaceKind
      },
      extraArguments: input.extraArguments
    })
  ]
}

export function createAuxiliaryWorkbenchWindow(
  options: CreateAuxiliaryWorkbenchWindowOptions
): CreatedAuxiliaryWorkbenchWindow {
  const { windowId, slotKey, surfaceKind, nativeSettings, preferredBounds } = options
  const minWidth = options.minWidth ?? boundsTracker.AUXILIARY_WINDOW_MIN_WIDTH
  const minHeight = options.minHeight ?? boundsTracker.AUXILIARY_WINDOW_MIN_HEIGHT
  const revealMode = options.revealMode ?? 'focus-safe'
  const settings = nativeSettings?.getSettings()
  const windowMaterial = material.resolveWindowMaterial(
    settings,
    { platform: process.platform, osRelease: release() },
    nativeTheme.prefersReducedTransparency
  )
  const { x, y, width, height, maximized } =
    options.initialBoundsOverride ??
    boundsTracker.resolveAuxiliaryWindowBounds({
      slotKey,
      nativeSettings,
      preferredBounds,
      minWidth,
      minHeight
    })
  const pumpHiddenFrames = hiddenFramePump.shouldPumpHiddenWindowFrames(
    process.env,
    process.platform
  )
  const window = new BrowserWindow({
    width,
    height,
    ...(x !== undefined && y !== undefined ? { x, y } : {}),
    minWidth,
    minHeight,
    title: options.title ?? 'Orca',
    show: false,
    acceptFirstMouse: true,
    autoHideMenuBar: true,
    ...windowMaterialOptions(
      windowMaterial,
      process.platform,
      nativeTheme.shouldUseDarkColors ? '#0a0a0a' : '#ffffff'
    ),
    ...auxiliaryWindowPlatformChromeOptions(),
    ...(options.icon ? { icon: options.icon } : {}),
    webPreferences: {
      preload: desktopPreloadPath(),
      sandbox: true,
      webviewTag: true,
      additionalArguments: buildAuxiliaryWindowAdditionalArguments({
        windowId,
        slotKey,
        surfaceKind,
        browserClientHostId: getBrowserClientHostId(),
        managedDevice: isSignInRequiredByManagedPolicy(),
        windowMaterial,
        env: process.env,
        platform: process.platform,
        extraArguments: wslHostsWindowArguments()
      })
    }
  })

  rememberWindowMaterial(window, windowMaterial)
  window.setMaxListeners(WEB_CONTENTS_MAX_LISTENERS_PER_EVENT)
  window.webContents.setMaxListeners(WEB_CONTENTS_MAX_LISTENERS_PER_EVENT)
  chromeIpc.registerRoutedWindowChromeIpc()
  const unregisterManagedWindow = windowRegistry.registerWindow({
    windowId,
    role: 'auxiliary-workbench',
    slotKey,
    surfaceKind,
    window
  })
  broadcastWindowTopologyChanged()
  installAuxiliaryWebviewSecurity(window)
  if (pumpHiddenFrames) {
    stopHiddenWindowFramePumpOnShow(window)
  }
  if (process.platform === 'darwin') {
    window.webContents.setBackgroundThrottling(true)
    installMacosVisibilityRepaint(window)
  }

  const closeState = createReversibleWindowCloseState(window, {
    isExternalClosing: options.isClosing
  })
  const maximizeRelay = chromeIpc.installWindowMaximizeRelay(window, {
    shouldRelay: () => !closeState.isClosing()
  })
  const activityRelay = installMainWindowActivityRelay(window)
  const trackedBounds = boundsTracker.trackAuxiliaryWindowBounds({
    slotKey,
    window,
    nativeSettings,
    minWidth,
    minHeight,
    isClosing: closeState.isClosing
  })
  const disposeZoomSync = installAuxiliaryWindowZoomSync(window, nativeSettings)
  window.once('ready-to-show', () => revealAuxiliaryWindow(window, revealMode, maximized))

  let disposed = false
  const dispose = (): void => {
    if (disposed) {
      return
    }
    disposed = true
    disposeZoomSync()
    closeState.dispose()
    trackedBounds.dispose()
    maximizeRelay.dispose()
    activityRelay.dispose()
    unregisterManagedWindow()
  }
  window.on('closed', () => {
    dispose()
    options.onClosed?.()
  })

  const load = (): void => {
    if (!window.isDestroyed()) {
      loadAuxiliaryWorkbenchWindow(window)
    }
  }
  if (!options.deferLoad) {
    load()
  }

  const suspendCloseTeardown = (): void => {
    closeState.suspendCloseTeardown()
    trackedBounds.freezeBounds()
  }
  const resumeAfterAbortedClose = (): void => {
    closeState.resumeAfterAbortedClose()
    trackedBounds.resumeBoundsPersistence()
  }
  return {
    windowId,
    slotKey,
    surfaceKind,
    window,
    maximizedOnRestore: maximized,
    closeState,
    load,
    freezeBounds: trackedBounds.freezeBounds,
    resumeBoundsPersistence: resumeAfterAbortedClose,
    suspendCloseTeardown,
    resumeAfterAbortedClose,
    dispose
  }
}
