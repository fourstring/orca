import { BrowserWindow } from 'electron'
import { windowRegistry } from './managed-window-registry'

export type ManagedWindowFocusSnapshot = {
  isDestroyed: boolean
  isFocused: boolean
}

export type ForegroundWindowCandidate = {
  isDestroyed: () => boolean
  isFocused: () => boolean
  isVisible?: () => boolean
  isMinimized?: () => boolean
}

function getElectronWindows(): BrowserWindow[] {
  return typeof BrowserWindow?.getAllWindows === 'function' ? BrowserWindow.getAllWindows() : []
}

export function hasAnyFocusedManagedWindow(
  snapshots: readonly ManagedWindowFocusSnapshot[]
): boolean {
  return snapshots.some((window) => !window.isDestroyed && window.isFocused)
}

export function isAnyManagedWindowForeground(
  fallbackWindow?: ForegroundWindowCandidate | null
): boolean {
  if (windowRegistry.isAnyManagedWindowFocused()) {
    return true
  }
  if (windowRegistry.listWorkbenchWindows().length > 0) {
    return false
  }
  const windows = getElectronWindows()
  if (windows.length > 0) {
    return hasAnyFocusedManagedWindow(
      windows.map((window) => ({
        isDestroyed: window.isDestroyed(),
        isFocused: window.isFocused()
      }))
    )
  }
  return Boolean(
    fallbackWindow &&
    !fallbackWindow.isDestroyed() &&
    (fallbackWindow.isVisible?.() ?? true) &&
    !(fallbackWindow.isMinimized?.() ?? false) &&
    fallbackWindow.isFocused()
  )
}

export function resolvePrimaryNotificationTargetWindow(): BrowserWindow | null {
  return (
    windowRegistry.getPrimaryWindow() ??
    getElectronWindows().find((window) => !window.isDestroyed()) ??
    null
  )
}
