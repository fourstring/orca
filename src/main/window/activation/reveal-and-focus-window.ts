import type { App, BrowserWindow } from 'electron'
import { safelyRevealWindow } from './focus-existing-window'
import { isBackgroundLaunch } from './foreground-activation-policy'

/** Reveal and raise a window to the foreground on macOS/Linux/Windows; suppresses focus stealing in background launches. */
export function revealAndFocusWindow(
  window: BrowserWindow,
  app: Pick<App, 'focus'>,
  platform: NodeJS.Platform = process.platform
): void {
  const background = isBackgroundLaunch()
  if (platform === 'darwin' && !background) {
    try {
      app.focus({ steal: true })
    } catch {
      // Best-effort; safelyRevealWindow still brings the target forward.
    }
  }
  safelyRevealWindow(window)
  // On Linux (Wayland/X11) and Windows, request app activation after reveal, then refocus and raise z-order.
  if (platform !== 'darwin' && !background) {
    try {
      app.focus()
    } catch {
      // Best-effort; BrowserWindow focus below may still work.
    }
    if (!window.isDestroyed()) {
      window.focus()
      try {
        window.moveTop?.()
      } catch {
        // Best-effort z-order raise on X11/Windows.
      }
    }
  }
}
