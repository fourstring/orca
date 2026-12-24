import { isBackgroundLaunch, isWindowlessLaunch } from '../activation/foreground-activation-policy'
import { appWindowByKey, isAppWindowRendererCrashed } from '../app-window-registry'
import { cancelPendingTrayClose } from '../main-window/pending-tray-close'
import { rendererPublicationThrottle } from '../visibility/renderer-publication-throttle'
import { windowDocTokenOf } from './window-document-generation'

/**
 * Unminimize a genuinely minimized target window and hold a bounded
 * background-throttling lease for explicit file navigation so rAF-backed
 * readiness/reveal can complete before post-navigation focusWindow runs.
 */
export function prepareMinimizedDesktopWindowForNavigation(
  windowKey: string,
  expectedDoc: string
): (() => void) | undefined {
  if (isBackgroundLaunch() || isWindowlessLaunch()) {
    return undefined
  }
  const entry = appWindowByKey(windowKey)
  if (
    !entry ||
    entry.window.isDestroyed() ||
    entry.window.webContents.isDestroyed() ||
    isAppWindowRendererCrashed(entry) ||
    windowDocTokenOf(entry.window.webContents) !== expectedDoc ||
    !entry.window.isMinimized()
  ) {
    return undefined
  }
  cancelPendingTrayClose(entry.window)
  let releaseThrottle: (() => void) | undefined
  try {
    releaseThrottle = rendererPublicationThrottle.acquire(entry.window.webContents)
    entry.window.restore()
  } catch {
    releaseThrottle?.()
    return undefined
  }
  return releaseThrottle
}
