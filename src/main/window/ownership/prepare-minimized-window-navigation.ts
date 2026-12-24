import { isBackgroundLaunch, isWindowlessLaunch } from '../activation/foreground-activation-policy'
import { appWindowByKey, isAppWindowRendererCrashed } from '../app-window-registry'
import { cancelPendingTrayClose } from '../main-window/pending-tray-close'
import { rendererPublicationThrottle } from '../visibility/renderer-publication-throttle'
import { windowDocTokenOf } from './window-document-generation'

/**
 * Unminimize a minimized target window and hold a bounded background-throttling lease
 * for minimized or never-shown windows during explicit file navigation so rAF-backed
 * readiness/reveal completes before post-navigation focusWindow runs.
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
    windowDocTokenOf(entry.window.webContents) !== expectedDoc
  ) {
    return undefined
  }
  const minimized = entry.window.isMinimized()
  if (!minimized && entry.window.isVisible()) {
    return undefined
  }
  cancelPendingTrayClose(entry.window)
  let releaseThrottle: (() => void) | undefined
  try {
    releaseThrottle = rendererPublicationThrottle.acquire(entry.window.webContents)
    if (minimized) {
      entry.window.restore()
    }
  } catch {
    releaseThrottle?.()
    return undefined
  }
  return releaseThrottle
}
