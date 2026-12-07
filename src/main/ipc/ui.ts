import {
  BrowserWindow,
  ipcMain,
  webContents,
  type IpcMainInvokeEvent,
  type WebContents
} from 'electron'
import type { Store } from '../persistence/loading-store/store'
import type { PersistedUIState } from '../../shared/orca-profiles/persisted-ui-state-types'
import { isFeatureInteractionId } from '../../shared/feature-education/interactions/feature-interactions'
import { isWslMoveWindowWriteHeld } from '../persistence/moving-wsl-projects/quiescence/wsl-move-window-write-hold'
import type { MainRendererSender } from './renderer-requests/main-renderer-sender-trust'
import { registerLazyIpcHandleGroup } from './lazy-ipc-handle-group'
import { activityMarkRegistryFor } from '../runtime/client/activity-marks/activity-mark-registry'
import type { ActivityMarkPatch } from '../../shared/agent-status/activity-marks/activity-mark-patch'
import {
  PRIMARY_LEFT_SIDEBAR_ONLY_FIELDS,
  WINDOW_LOCAL_CHROME_FIELDS
} from '../../shared/multi-window/persisted-ui-field-scope'
import {
  normalizeAuxiliaryWindowChromeState,
  normalizeAuxiliaryWindowsMap
} from '../../shared/multi-window/auxiliary-window-ui-normalization'
import {
  isWindowSlotKey,
  type AuxiliaryWindowChromeState,
  type WindowSlotKey
} from '../../shared/multi-window/window-descriptor-types'
import type { WorktreeKeyedUIPreferencePatch } from '../../shared/multi-window/window-bus-protocol'
import {
  patchStoreWorktreeKeyedUIPreference,
  resolveBatchedUIUpdateWithWorktreeKeyedPatches
} from '../persistence/applying-settings/worktree-keyed-ui-patch'
import { windowRegistry } from '../window/registry/managed-window-registry'
import { getRendererChannelRoutingMode } from '../window/registry/renderer-channel-routing-policy'
import { windowSenderTrustRegistry } from '../window/registry/window-sender-trust-registry'
import { setMultiWindowIpcHandlers } from './register-multi-window-ipc'

const UI_JIRA_FILTER_IPC_CHANNELS = [
  'ui:getJiraQuickFilters',
  'ui:setJiraQuickFilters',
  'ui:getJiraSavedFilters',
  'ui:mutateJiraSavedFilters'
] as const

const PRIMARY_ONLY_UI_SET_KEYS = [
  ...PRIMARY_LEFT_SIDEBAR_ONLY_FIELDS,
  ...WINDOW_LOCAL_CHROME_FIELDS,
  'hideSleepingWorkspaces',
  'activeView',
  'lastActiveRepoId',
  'lastActiveWorktreeId',
  'windowBounds',
  'windowMaximized',
  'windowFullScreen',
  'detachedWindows',
  'auxiliaryWindows'
] as const satisfies readonly (keyof PersistedUIState)[]

function omitPrimaryOnlyUISetFields(args: Partial<PersistedUIState>): Partial<PersistedUIState> {
  const filtered: Partial<PersistedUIState> = { ...args }
  for (const key of PRIMARY_ONLY_UI_SET_KEYS) {
    delete filtered[key]
  }
  return filtered
}

let trustedUIRendererWebContentsId: number | null = null

export function setTrustedUIRendererWebContentsId(webContentsId: number | null): void {
  trustedUIRendererWebContentsId = webContentsId
}

export function clearTrustedUIRendererWebContentsId(webContentsId: number): void {
  if (trustedUIRendererWebContentsId === webContentsId) {
    trustedUIRendererWebContentsId = null
  }
}

export function sendToTrustedUIRenderer(
  channel: string,
  payload: unknown,
  excludedWebContentsId?: number
): void {
  if (
    getRendererChannelRoutingMode(channel) === 'workbench-fanout' &&
    windowRegistry.listWorkbenchWebContents().length > 0
  ) {
    windowRegistry.broadcastToWorkbenchWindows(channel, payload, {
      excludeWebContentsId: excludedWebContentsId
    })
    return
  }
  const renderer = getTrustedUIRendererWebContents(excludedWebContentsId)
  renderer?.send(channel, payload)
}

export function getTrustedUIRendererWebContents(
  excludedWebContentsId?: number
): WebContents | null {
  const primary = windowRegistry.getPrimaryWebContents()
  if (primary) {
    return primary.id === excludedWebContentsId ? null : primary
  }
  // Target only trusted app UI; retained browser/utility windows cannot consume these events.
  const rendererId = trustedUIRendererWebContentsId
  if (rendererId == null || rendererId === excludedWebContentsId) {
    return null
  }
  const renderer = webContents.fromId(rendererId)
  if (!renderer || renderer.isDestroyed()) {
    return null
  }
  return renderer
}

export function getTrustedUIRendererWindow(): BrowserWindow | null {
  const primaryWindow = windowRegistry.getPrimaryWindow()
  if (primaryWindow) {
    return primaryWindow
  }
  const renderer = getTrustedUIRendererWebContents()
  return renderer ? BrowserWindow.fromWebContents(renderer) : null
}

export function registerUIHandlers(
  store: Store,
  options: { isDashboardPopoutRenderer?: (sender: WebContents) => boolean } = {}
): void {
  store.onUIChanged((ui) => sendToTrustedUIRenderer('ui:stateChanged', ui))

  setMultiWindowIpcHandlers({
    getAuxiliaryUI: (_event: IpcMainInvokeEvent, slotKey: WindowSlotKey) => {
      if (!isWindowSlotKey(slotKey) || slotKey === 'primary') {
        return null
      }
      const existing = store.getUI().auxiliaryWindows?.[slotKey]
      return existing ? normalizeAuxiliaryWindowChromeState(existing) : null
    },
    patchAuxiliaryUI: (
      event: IpcMainInvokeEvent,
      slotKey: WindowSlotKey,
      patch: Partial<AuxiliaryWindowChromeState>
    ) => {
      if (isWslMoveWindowWriteHeld()) {
        return
      }
      if (
        !isWindowSlotKey(slotKey) ||
        slotKey === 'primary' ||
        windowRegistry.slotOf(event.sender) !== slotKey
      ) {
        throw new Error('AUXILIARY_SLOT_OWNERSHIP_REQUIRED')
      }
      const sanitizedPatch = normalizeAuxiliaryWindowChromeState(patch)
      if (Object.keys(sanitizedPatch).length === 0) {
        return
      }
      const currentAuxiliaryWindows = normalizeAuxiliaryWindowsMap(store.getUI().auxiliaryWindows)
      const nextSlotState = normalizeAuxiliaryWindowChromeState({
        ...currentAuxiliaryWindows[slotKey],
        ...sanitizedPatch
      })
      store.updateUI({
        auxiliaryWindows: {
          ...currentAuxiliaryWindows,
          [slotKey]: nextSlotState
        }
      })
    },
    patchWorktreeKeyedPrefs: (
      _event: IpcMainInvokeEvent,
      patch: WorktreeKeyedUIPreferencePatch
    ) => {
      if (!isWslMoveWindowWriteHeld()) {
        patchStoreWorktreeKeyedUIPreference(store, patch)
      }
    }
  })

  registerLazyIpcHandleGroup(UI_JIRA_FILTER_IPC_CHANNELS, async (ipc) => {
    const { registerUiJiraFilterHandlers } = await import('./ui-jira-filters-ipc')
    registerUiJiraFilterHandlers(store, ipc)
  })
  ipcMain.handle('ui:get', () => {
    return store.getUI()
  })

  ipcMain.handle('ui:set', (event, args: Partial<PersistedUIState>) => {
    // A window a WSL move rewrote under is stale until main reloads it.
    if (isWslMoveWindowWriteHeld() || !args || typeof args !== 'object') {
      return
    }
    const isPrimaryOwner = windowSenderTrustRegistry.hasWindowSenderCapability(
      event,
      'primary-owner'
    )
    if (!isPrimaryOwner) {
      const isTrustedNonPrimary =
        windowSenderTrustRegistry.hasWindowSenderCapability(event, 'workbench-ui') ||
        windowSenderTrustRegistry.hasSenderCapability(event.sender, 'dashboard-popout') ||
        options.isDashboardPopoutRenderer?.(event.sender) === true
      if (!isTrustedNonPrimary) {
        return
      }
    }
    const scopedUpdates = isPrimaryOwner ? args : omitPrimaryOnlyUISetFields(args)
    const batched = resolveBatchedUIUpdateWithWorktreeKeyedPatches(store.getUI(), scopedUpdates)
    if (Object.keys(batched).length > 0) {
      store.updateUI(batched)
    }
  })

  // The window's Activity marks go per key, so a paired device's change to another key is never overwritten.
  ipcMain.handle('ui:patchActivityMarks', (_event, patch: ActivityMarkPatch, live?: unknown) => {
    if (!isWslMoveWindowWriteHeld()) {
      const liveKeys =
        Array.isArray(live) && live.every((key) => typeof key === 'string') ? live : undefined
      activityMarkRegistryFor(store).apply(patch, liveKeys)
    }
  })

  ipcMain.handle('ui:recordFeatureInteraction', (_event, id: unknown) => {
    if (!isFeatureInteractionId(id)) {
      throw new Error('invalid_feature_interaction_id')
    }
    return store.recordFeatureInteraction(id)
  })

  ipcMain.removeAllListeners('ui:performNativePaste')
  ipcMain.on('ui:performNativePaste', (event, options?: { mode?: unknown }) => {
    if (!isTrustedUIRenderer(event.sender)) {
      return
    }
    // Unclaimed app-menu paste falls back only to the requesting window.
    const webContents = BrowserWindow.fromWebContents(event.sender)?.webContents
    if (options?.mode === 'paste-and-match-style') {
      webContents?.pasteAndMatchStyle()
      return
    }
    webContents?.paste()
  })

  ipcMain.removeAllListeners('ui:performNativeSelectionAction')
  ipcMain.on('ui:performNativeSelectionAction', (event, action: unknown) => {
    if (
      !isTrustedUIRenderer(event.sender) &&
      !windowSenderTrustRegistry.hasSenderCapability(event.sender, 'dashboard-popout') &&
      options.isDashboardPopoutRenderer?.(event.sender) !== true
    ) {
      return
    }
    const target = BrowserWindow.fromWebContents(event.sender)?.webContents
    if (action === 'copy') {
      target?.copy()
    } else if (action === 'select-all') {
      target?.selectAll()
    }
  })
}

export function isTrustedUIRenderer(sender: MainRendererSender): boolean {
  return windowSenderTrustRegistry.hasSenderCapability(sender, 'workbench-ui')
}

export function isTrustedPrimaryUIRenderer(sender: MainRendererSender): boolean {
  return windowSenderTrustRegistry.hasSenderCapability(sender, 'primary-owner')
}

export function isTrustedUIRendererMainFrame(event: {
  sender: MainRendererSender & { mainFrame: unknown }
  senderFrame: unknown
}): boolean {
  return windowSenderTrustRegistry.hasWindowSenderCapability(event, 'primary-owner')
}
