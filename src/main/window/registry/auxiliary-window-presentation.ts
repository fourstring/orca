import { app, type BrowserWindow } from 'electron'
import { pathToFileURL } from 'node:url'
import { uiZoomFactorFromLevel } from '../../../shared/app-lifecycle/windows/ui-zoom-level'
import type { NativeSettingsProjection } from '../../core-desktop/native-settings-projection'
import { installRendererHangStackPolicy } from '../../hang-watchdog/renderer-hang-stack-policy'
import * as activation from '../activation/foreground-activation-policy'
import { desktopRendererHtmlPath } from '../desktop-bundle-paths'
import * as visual from '../main-window/main-window-visual-lifecycle'
import { mainWindowLoadErrorCode } from '../renderer-recovery/main-window-load-error-code'

export type AuxiliaryWindowRevealMode = 'none' | 'focus-safe' | 'inactive'

export function auxiliaryWindowPlatformChromeOptions(): Partial<Electron.BrowserWindowConstructorOptions> {
  if (process.platform === 'darwin') {
    return {
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: {
        x: visual.TRAFFIC_LIGHT_X,
        y: visual.TITLEBAR_CSS_CENTER - visual.TRAFFIC_LIGHT_RADIUS
      }
    }
  }
  return process.platform === 'win32'
    ? { titleBarStyle: 'hidden' }
    : process.platform === 'linux'
      ? { frame: false }
      : {}
}

export function revealAuxiliaryWindow(
  window: BrowserWindow,
  mode: AuxiliaryWindowRevealMode,
  maximized: boolean
): void {
  if (window.isDestroyed() || mode === 'none' || activation.isWindowlessLaunch()) {
    return
  }
  if (mode === 'inactive') {
    window.showInactive()
    // Maximizing on Windows activates the window; stay restored there to avoid stealing focus.
    if (maximized && process.platform !== 'win32') {
      window.maximize()
    }
    return
  }
  if (maximized && !activation.isBackgroundLaunch()) {
    window.maximize()
  }
  activation.showWindowWithoutStealingFocus(window)
}

export function loadAuxiliaryWorkbenchWindow(window: BrowserWindow): void {
  const devUrl = !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined
  const htmlPath = desktopRendererHtmlPath('auxiliary.html')
  const targetUrl = devUrl
    ? `${devUrl.replace(/\/+$/, '')}/auxiliary.html`
    : pathToFileURL(htmlPath).href
  installRendererHangStackPolicy(window.webContents, targetUrl)
  const loadPromise = devUrl ? window.loadURL(targetUrl) : window.loadFile(htmlPath)
  loadPromise.catch((cause: unknown) => {
    const error = cause instanceof Error ? cause : new Error(String(cause))
    if (!window.isDestroyed() && mainWindowLoadErrorCode(error) !== 'ERR_ABORTED') {
      console.error('[multi-window] Auxiliary window load failed:', error)
    }
  })
}

export function installAuxiliaryWindowZoomSync(
  window: BrowserWindow,
  nativeSettings: NativeSettingsProjection | null
): () => void {
  const applyZoom = (level: number): void => {
    if (window.isDestroyed() || window.webContents.isDestroyed()) {
      return
    }
    window.webContents.setZoomLevel(level)
    if (process.platform === 'darwin') {
      visual.syncTrafficLightPosition(window, uiZoomFactorFromLevel(level))
    }
  }
  window.webContents.on('dom-ready', () => applyZoom(nativeSettings?.getUI().uiZoomLevel ?? 0))
  let lastZoomLevel = nativeSettings?.getUI().uiZoomLevel ?? 0
  const offUI = nativeSettings?.onUIChanged((ui) => {
    const next = ui.uiZoomLevel ?? 0
    if (next !== lastZoomLevel) {
      lastZoomLevel = next
      applyZoom(next)
    }
  })
  return () => offUI?.()
}
