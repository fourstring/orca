import type { BrowserWindow } from 'electron'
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
  return Boolean(
    fallbackWindow &&
    !fallbackWindow.isDestroyed() &&
    (fallbackWindow.isVisible?.() ?? true) &&
    !(fallbackWindow.isMinimized?.() ?? false) &&
    fallbackWindow.isFocused()
  )
}

export function resolvePrimaryNotificationTargetWindow(): BrowserWindow | null {
  return windowRegistry.getPrimaryWindow()
}
