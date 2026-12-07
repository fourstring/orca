import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { windowRegistry } from '../registry/managed-window-registry'
import { readSenderMainFrame } from '../registry/window-sender-trust-registry'

const ACTIVE_CHANGED_CHANNEL = 'window:active-changed'
const IS_ACTIVE_CHANNEL = 'window:isActive'

const ACTIVITY_EVENTS = ['focus', 'blur', 'minimize', 'restore', 'hide', 'show'] as const
type ActivityEvent = (typeof ACTIVITY_EVENTS)[number]

/** The parts of a BrowserWindow the relay uses. */
export type ActivityWindow = {
  isDestroyed: () => boolean
  isFocused: () => boolean
  isVisible: () => boolean
  isMinimized: () => boolean
  // Method syntax: BrowserWindow declares one overload per event, which only this form accepts.
  on(event: ActivityEvent, listener: () => void): unknown
  removeListener?(event: ActivityEvent, listener: () => void): unknown
  webContents: {
    id?: number
    isDestroyed: () => boolean
    send: (channel: string, active: boolean) => void
  }
}

const trackedWindows = new Set<ActivityWindow>()
const trackedByWebContents = new Map<object, ActivityWindow>()
const trackedByWebContentsId = new Map<number, ActivityWindow>()

/** Focused, shown and not minimized: the window the user is looking at and working in. */
export function isWindowActive(window: ActivityWindow): boolean {
  return !window.isDestroyed() && window.isFocused() && window.isVisible() && !window.isMinimized()
}

function resolveActivityWindowForEvent(event?: IpcMainInvokeEvent): ActivityWindow | null {
  const sender = event?.sender
  if (!sender) {
    // Unit tests may invoke the ipcMain handler without an Electron sender object.
    if (trackedWindows.size === 1) {
      return trackedWindows.values().next().value ?? null
    }
    return null
  }
  const mainFrame = readSenderMainFrame(sender)
  if (event.senderFrame != null && mainFrame != null && event.senderFrame !== mainFrame) {
    return null
  }
  if (typeof sender.id === 'number') {
    const managed = windowRegistry.fromSender(sender)
    if (managed) {
      return managed.window
    }
  }
  const byReference = trackedByWebContents.get(sender)
  if (byReference) {
    return byReference
  }
  if (typeof sender.id === 'number') {
    return trackedByWebContentsId.get(sender.id) ?? null
  }
  return null
}

function handleIsWindowActive(event?: IpcMainInvokeEvent): boolean {
  const target = resolveActivityWindowForEvent(event)
  return target ? isWindowActive(target) : false
}

/** Tells the renderer when the window becomes or stops being active. Why from main: the
 *  renderer's `visibilityState` can stay 'visible' while the window is minimized or hidden. */
export function installWindowActivityRelay(window: ActivityWindow): { dispose: () => void } {
  // Capture webContents up front because Electron throws if accessed after 'closed'.
  const contents = window.webContents
  const webContentsId = typeof contents.id === 'number' ? contents.id : null
  let last: boolean | null = null
  const relay = (): void => {
    const active = isWindowActive(window)
    if (active === last || contents.isDestroyed()) {
      return
    }
    last = active
    contents.send(ACTIVE_CHANGED_CHANNEL, active)
  }
  for (const event of ACTIVITY_EVENTS) {
    window.on(event, relay)
  }
  trackedWindows.add(window)
  trackedByWebContents.set(contents, window)
  if (webContentsId !== null) {
    trackedByWebContentsId.set(webContentsId, window)
  }
  ipcMain.removeHandler(IS_ACTIVE_CHANNEL)
  ipcMain.handle(IS_ACTIVE_CHANNEL, handleIsWindowActive)

  let disposed = false
  return {
    dispose: () => {
      if (disposed) {
        return
      }
      disposed = true
      if (!window.isDestroyed()) {
        for (const event of ACTIVITY_EVENTS) {
          window.removeListener?.(event, relay)
        }
      }
      trackedWindows.delete(window)
      if (trackedByWebContents.get(contents) === window) {
        trackedByWebContents.delete(contents)
      }
      if (webContentsId !== null && trackedByWebContentsId.get(webContentsId) === window) {
        trackedByWebContentsId.delete(webContentsId)
      }
      if (trackedWindows.size === 0) {
        ipcMain.removeHandler(IS_ACTIVE_CHANNEL)
      }
    }
  }
}

export const installMainWindowActivityRelay = installWindowActivityRelay
