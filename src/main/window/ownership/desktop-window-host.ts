import { randomUUID } from 'node:crypto'
import { ipcMain, type IpcMainEvent } from 'electron'
import type { KeybindingOverrides } from '../../../shared/keybindings/types'
import {
  MAIN_WINDOW_KEY,
  workspaceIdentityOf
} from '../../../shared/window-ownership/window-claims'
import type { NativeSettingsProjection } from '../../core-desktop/native-settings-projection'
import { QUIESCE_RELEASE_TIMEOUT_MS } from '../../runtime/window-ownership/window-ownership-ports'
import { translateMain } from '../../i18n/main-i18n'
import type {
  OpenOwnedWindowRequest,
  WindowOwnershipPersistencePort,
  WindowOwnershipWindowPort
} from '../../runtime/window-ownership/window-ownership-ports'
import {
  appWindowByKey,
  fullAppWindows,
  isAppWindowRendererCrashed,
  isFullTrustWindowSender,
  onAppWindowsChanged
} from '../app-window-registry'
import { sendToAllFullWindows } from '../app-window-routing'
import { appWindowList } from '../window-list/app-window-list-coordinator'
import { carryOverMovedBotFolds, notifyLiveSecondaryWindowUI } from './bot-fold-carryover-sync'
import type { DesktopWindowOwnershipCore } from './desktop-window-ownership-core'
import { installDesktopWindowOwnershipIpc } from './desktop-window-ownership-ipc'
import { createGuardedUnclaimedCloser } from './desktop-window-ownership-draft-ipc'
import { createDesktopViewStateWindowHooks } from './desktop-window-ownership-view-state-ipc'
import { registerDesktopWindowOwnershipRestore } from './desktop-window-ownership-restore'
import {
  createSecondaryFullWindowOpener,
  safeWindowBoundsOf,
  seedAndResolveNewSecondaryWindowBounds
} from './secondary-full-window-opener'
import {
  createSecondaryWindowCrashWatcher,
  focusRegisteredDesktopWindow
} from './secondary-window-crash-recovery'
import { openMainWindowIfAvailable } from './workspace-selection'

const closeGuards = new WeakSet<Electron.WebContents>()

export type DesktopWindowHostDeps = {
  readonly core: DesktopWindowOwnershipCore
  readonly nativeSettings: NativeSettingsProjection | null
  readonly isQuitting: () => boolean
  readonly onQuitAborted?: () => void
  readonly getKeybindings?: () => KeybindingOverrides | undefined
}

export type DesktopWindowHostWindowPort = Omit<WindowOwnershipWindowPort, 'openWindow'> & {
  openWindow(request: OpenOwnedWindowRequest, titleOverride?: string | null): boolean
}

export type DesktopWindowHost = {
  readonly windows: DesktopWindowHostWindowPort
  readonly persistence: WindowOwnershipPersistencePort
  dispose(): void
}

export function createDesktopWindowHost(deps: DesktopWindowHostDeps): DesktopWindowHost {
  const { core, nativeSettings, isQuitting, onQuitAborted, getKeybindings } = deps
  const bypassCloseKeys = new Set<string>()
  const ipc = installDesktopWindowOwnershipIpc({ core })
  const registerCloseGuard = (event: IpcMainEvent): void => {
    if (isFullTrustWindowSender(event.sender) && event.senderFrame === event.sender.mainFrame) {
      closeGuards.add(event.sender)
    }
  }
  ipcMain.on('ownership:closeGuardReady', registerCloseGuard)
  const canCloseSecondary = async (
    windowKey: string,
    mode: 'check' | 'check-unclaimed' = 'check'
  ): Promise<boolean> => {
    const entry = appWindowByKey(windowKey)
    if (!entry || isAppWindowRendererCrashed(entry) || !closeGuards.has(entry.window.webContents)) {
      return true
    }
    const response = await ipc.requestWindowRelease(
      windowKey,
      { transferId: randomUUID(), workspaces: [], windowClose: mode },
      QUIESCE_RELEASE_TIMEOUT_MS
    )
    return (
      !!response &&
      !response.flushIncomplete &&
      !isQuitting() &&
      entry.webContentsId === appWindowByKey(windowKey)?.webContentsId
    )
  }
  const destroyUnclaimed = (windowKey: string, expectedWebContentsId: number): void => {
    const current = appWindowByKey(windowKey)
    if (
      !current ||
      current.webContentsId !== expectedWebContentsId ||
      core.isWindowClosing(windowKey) ||
      core.hasWindowClaims?.(windowKey) === true
    ) {
      return
    }
    bypassCloseKeys.add(windowKey)
    try {
      if (!current.window.isDestroyed()) {
        current.window.destroy()
      }
    } finally {
      bypassCloseKeys.delete(windowKey)
    }
  }
  const closeGuardedUnclaimed = createGuardedUnclaimedCloser({
    canClose: (windowKey) => canCloseSecondary(windowKey, 'check-unclaimed'),
    destroyNow: destroyUnclaimed
  })
  const openSecondaryFullWindow = createSecondaryFullWindowOpener({
    handleWindowClosing: async (windowKey, bounds) =>
      (await canCloseSecondary(windowKey)) &&
      (await core.handleWindowClosing(windowKey, bounds)) &&
      (await canCloseSecondary(windowKey)),
    nativeSettings,
    isQuitting,
    onQuitAborted,
    bypassCloseKeys,
    getKeybindings
  })

  const sendToWindow = (windowKey: string, channel: string, payload: unknown): void => {
    const entry = appWindowByKey(windowKey)
    if (!entry) {
      return
    }
    try {
      entry.window.webContents.send(channel, payload)
    } catch {
      // Ignore send to a closing or disposing window.
    }
  }
  const viewStateHooks = createDesktopViewStateWindowHooks(core, sendToWindow)

  const windows: DesktopWindowHostWindowPort = {
    ...viewStateHooks.windowPort,
    isLive: (windowKey) => {
      const entry = appWindowByKey(windowKey)
      return entry !== null && !isAppWindowRendererCrashed(entry)
    },
    isCrashed: (windowKey) => {
      const entry = appWindowByKey(windowKey)
      return entry !== null && isAppWindowRendererCrashed(entry)
    },
    getRendererId: (windowKey) => appWindowByKey(windowKey)?.webContentsId ?? null,
    isReady: (windowKey) => {
      const entry = appWindowByKey(windowKey)
      return (
        entry !== null &&
        !isAppWindowRendererCrashed(entry) &&
        (core.hasLayoutSubscription?.(windowKey) ?? true)
      )
    },
    isFocused: (windowKey) => appWindowByKey(windowKey)?.window.isFocused() ?? false,
    getWindowId: (windowKey) => appWindowByKey(windowKey)?.window.id ?? null,
    openMainWindow: async () => {
      try {
        return await openMainWindowIfAvailable()
      } catch (error) {
        console.warn('[window-ownership] Failed to reopen main window:', error)
        return false
      }
    },
    translateLabel: (key) =>
      key === 'mainWindow'
        ? translateMain('menu.mainWindow', 'Main Window')
        : translateMain('sidebar.windowMenu.floatingTerminal', 'Floating Terminal'),
    openWindow: (request, titleOverride) => {
      try {
        const claims = request.claims ?? [request.primaryClaim]
        const resolvedBounds = seedAndResolveNewSecondaryWindowBounds({
          ...request,
          requestedBounds: request.bounds,
          nativeSettings,
          claims,
          resolveBotSourceWindowKey: (claim) =>
            core.ownerOf(workspaceIdentityOf(claim.hostId, claim.homeWorkspaceKey))
        })
        const label =
          titleOverride !== undefined ? titleOverride : (core.describeClaimsTitle?.(claims) ?? null)
        openSecondaryFullWindow({
          kind: request.kind,
          windowKey: request.windowKey,
          title: label,
          bounds: resolvedBounds,
          showOnReady: false
        })
        return true
      } catch (error) {
        appWindowList.ui.clear(request.windowKey)
        console.warn(`[window-ownership] Failed to open ${request.kind} window:`, error)
        return false
      }
    },
    waitUntilReady: (windowKey, timeoutMs) => core.waitUntilWindowReady(windowKey, timeoutMs),
    destroyWindow: (windowKey) => {
      const entry = appWindowByKey(windowKey)
      if (!entry) {
        return
      }
      bypassCloseKeys.add(windowKey)
      try {
        entry.window.destroy()
      } finally {
        bypassCloseKeys.delete(windowKey)
      }
    },
    closeWindow: (windowKey) => {
      const entry = appWindowByKey(windowKey)
      if (!entry || core.isWindowClosing(windowKey)) {
        return
      }
      if (isAppWindowRendererCrashed(entry) || !closeGuards.has(entry.window.webContents)) {
        destroyUnclaimed(windowKey, entry.webContentsId)
      } else {
        closeGuardedUnclaimed(windowKey, entry.webContentsId)
      }
    },
    focusWindow: (windowKey, mode) =>
      focusRegisteredDesktopWindow(windowKey, mode, (deadKey, webContentsId) => {
        void core.handleWindowRendererGone(deadKey, webContentsId)
      }),
    requestRelease: (windowKey, request, timeoutMs) =>
      ipc.requestWindowRelease(
        windowKey,
        core.isWindowClosing(windowKey) ? { ...request, windowClose: 'release' } : request,
        timeoutMs
      ),
    revealEditor: (windowKey, target) =>
      sendToWindow(windowKey, 'ui:focusEditorTab', { ...target, userInitiated: true }),
    notifyReleaseAborted: (windowKey, transferId) => {
      sendToWindow(windowKey, 'ownership:releaseAborted', { transferId })
    },
    notifyReleaseSettled: (windowKey, notice) => {
      sendToWindow(windowKey, 'ownership:releaseSettled', notice)
    },
    broadcastChanged: (snapshot) => {
      sendToAllFullWindows('ownership:changed', snapshot)
    },
    sendMoved: (windowKey, notice) => {
      sendToWindow(windowKey, 'ownership:moved', notice)
    },
    sendMoveFailed: (windowKey, notice) => {
      sendToWindow(windowKey, 'ownership:moveFailed', notice)
    },
    onBotMovesCommitted: (moves) => {
      carryOverMovedBotFolds({
        moves,
        nativeSettings,
        windowUIStore: appWindowList.ui,
        notifySecondaryWindow: notifyLiveSecondaryWindowUI
      })
    },
    getBounds: (windowKey) => {
      const entry = appWindowByKey(windowKey)
      return entry ? safeWindowBoundsOf(entry.window) : null
    },
    listRegisteredWindowKeys: () => fullAppWindows().map((entry) => entry.windowKey)
  }

  const persistence: WindowOwnershipPersistencePort = {
    setWindowPayload: (windowKey, payload, options) =>
      appWindowList.setWindowPayload(windowKey, payload, options),
    clearWindowPayload: (windowKey) => appWindowList.setWindowPayload(windowKey, undefined)
  }

  // Register P4 restore filter and stage-1 openers BEFORE restoreSecondaryWindowsAfterPrimary (§6.5 step 5).
  const unregisterRestore = registerDesktopWindowOwnershipRestore({
    restoredWindow: (windowKey) => core.restoredWindow(windowKey),
    openSecondaryWindow: openSecondaryFullWindow,
    nativeSettings
  })

  const crashWatcher = createSecondaryWindowCrashWatcher({
    isQuitting,
    bypassCloseKeys,
    onSecondaryRendererGone: (windowKey, webContentsId) => {
      void core.handleWindowRendererGone(windowKey, webContentsId)
    }
  })

  const unsubscribeRegistry = onAppWindowsChanged((event) => {
    if (event.type === 'registered') {
      crashWatcher.attach(event.entry)
      return
    }
    crashWatcher.detach(event.entry)
    if (event.entry.trust === 'full' && event.entry.windowKey !== MAIN_WINDOW_KEY) {
      void core.handleWindowUnregistered(event.entry.windowKey)
    }
  })

  return {
    windows,
    persistence,
    dispose: () => {
      ipcMain.removeListener('ownership:closeGuardReady', registerCloseGuard)
      ipc.dispose()
      unregisterRestore()
      unsubscribeRegistry()
      crashWatcher.dispose()
      viewStateHooks.dispose()
    }
  }
}
