import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import type { KeybindingService } from '../keybindings/keybinding-service'
import type { Store } from '../persistence/loading-store/store'
import type { PluginService } from '../plugins/plugin-service'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { ORCA_MULTI_WINDOW_ENABLED } from '../../shared/multi-window/multi-window-switch'
import {
  MULTI_WINDOW_IPC_CHANNELS,
  type AuxiliaryDeckGetResult,
  type AuxiliaryDeckPatchResult,
  type WindowBusEnvelope,
  type WorkspaceDragTokenRecord,
  type WorktreeKeyedUIPreferencePatch
} from '../../shared/multi-window/window-bus-protocol'
import type {
  AuxiliaryWindowChromeState,
  DetachedSurfaceSpec,
  OrcaWindowId,
  WindowSlotKey
} from '../../shared/multi-window/window-descriptor-types'
import {
  assertAuxiliarySlotSender,
  authorizeWorkbenchSender,
  requireAuxiliarySlotSender,
  requirePrimaryOwnerSender,
  requireWorkbenchSender
} from '../window/registry/window-sender-trust-registry'
import { installDefaultWindowBusHub } from '../window/bus/window-bus-hub'

export type MultiWindowIpcContext = {
  readonly store: Store
  readonly runtime: OrcaRuntimeService
  readonly keybindings?: KeybindingService
  readonly pluginService?: PluginService
}

export type MultiWindowIpcHandlerSlots = {
  detachSurface: (
    event: IpcMainInvokeEvent,
    spec: DetachedSurfaceSpec
  ) => Promise<{ ok: boolean; windowId?: OrcaWindowId; reason?: string }>
  requestRedock: (
    event: IpcMainInvokeEvent,
    slotKey: WindowSlotKey
  ) => Promise<{ ok: boolean; reason?: string }>
  confirmAuxiliaryClose: (event: IpcMainEvent, slotKey: WindowSlotKey) => void
  getAuxiliaryUI: (
    event: IpcMainInvokeEvent,
    slotKey: WindowSlotKey
  ) => Promise<AuxiliaryWindowChromeState | null> | AuxiliaryWindowChromeState | null
  patchAuxiliaryUI: (
    event: IpcMainInvokeEvent,
    slotKey: WindowSlotKey,
    patch: Partial<AuxiliaryWindowChromeState>
  ) => Promise<void> | void
  patchWorktreeKeyedPrefs: (
    event: IpcMainInvokeEvent,
    patch: WorktreeKeyedUIPreferencePatch
  ) => Promise<void> | void
  getAuxiliaryDecks: (
    event: IpcMainInvokeEvent,
    slotKey: WindowSlotKey
  ) => AuxiliaryDeckGetResult | Promise<AuxiliaryDeckGetResult>
  patchAuxiliaryDeck: (
    event: IpcMainInvokeEvent,
    slotKey: WindowSlotKey,
    deck: unknown
  ) => Promise<AuxiliaryDeckPatchResult> | AuxiliaryDeckPatchResult
  stageAuxiliaryBeforeUnloadSync: (
    event: IpcMainEvent,
    slotKey: WindowSlotKey,
    deck: unknown
  ) => boolean
  requestAuxiliaryContentWidth: (
    event: IpcMainInvokeEvent,
    minWidth: number
  ) => Promise<void> | void
  issueDragToken: (
    event: IpcMainInvokeEvent
  ) => Promise<WorkspaceDragTokenRecord | null> | WorkspaceDragTokenRecord | null
  revokeDragToken: (event: IpcMainInvokeEvent, token: string) => Promise<void> | void
  busPost: (event: IpcMainEvent, envelope: WindowBusEnvelope) => void
}

const handlerSlots: Partial<MultiWindowIpcHandlerSlots> = {}
const contextReadyListeners = new Set<(context: MultiWindowIpcContext) => void>()
let activeContext: MultiWindowIpcContext | null = null

const HANDLER_SLOT_KEYS: readonly (keyof MultiWindowIpcHandlerSlots)[] = [
  'detachSurface',
  'requestRedock',
  'confirmAuxiliaryClose',
  'getAuxiliaryUI',
  'patchAuxiliaryUI',
  'patchWorktreeKeyedPrefs',
  'getAuxiliaryDecks',
  'patchAuxiliaryDeck',
  'stageAuxiliaryBeforeUnloadSync',
  'requestAuxiliaryContentWidth',
  'issueDragToken',
  'revokeDragToken',
  'busPost'
]

function clearMatchingSlot<K extends keyof MultiWindowIpcHandlerSlots>(
  key: K,
  applied: Partial<MultiWindowIpcHandlerSlots>
): void {
  if (applied[key] !== undefined && handlerSlots[key] === applied[key]) {
    delete handlerSlots[key]
  }
}

export function setMultiWindowIpcHandlers(
  handlers: Partial<MultiWindowIpcHandlerSlots>
): () => void {
  Object.assign(handlerSlots, handlers)
  return () => {
    for (const key of HANDLER_SLOT_KEYS) {
      clearMatchingSlot(key, handlers)
    }
  }
}

export function getMultiWindowIpcContext(): MultiWindowIpcContext | null {
  return activeContext
}

export function onMultiWindowIpcContextReady(
  listener: (context: MultiWindowIpcContext) => void
): () => void {
  contextReadyListeners.add(listener)
  if (activeContext) {
    listener(activeContext)
  }
  return () => contextReadyListeners.delete(listener)
}

const INBOUND_INVOKE_CHANNELS = [
  MULTI_WINDOW_IPC_CHANNELS.DETACH_SURFACE,
  MULTI_WINDOW_IPC_CHANNELS.REQUEST_REDOCK,
  MULTI_WINDOW_IPC_CHANNELS.GET_AUXILIARY_UI,
  MULTI_WINDOW_IPC_CHANNELS.PATCH_AUXILIARY_UI,
  MULTI_WINDOW_IPC_CHANNELS.PATCH_WORKTREE_KEYED_PREFS,
  MULTI_WINDOW_IPC_CHANNELS.GET_AUXILIARY_DECKS,
  MULTI_WINDOW_IPC_CHANNELS.PATCH_AUXILIARY_DECK,
  MULTI_WINDOW_IPC_CHANNELS.REQUEST_AUXILIARY_CONTENT_WIDTH,
  MULTI_WINDOW_IPC_CHANNELS.ISSUE_DRAG_TOKEN,
  MULTI_WINDOW_IPC_CHANNELS.REVOKE_DRAG_TOKEN
] as const

const INBOUND_SEND_CHANNELS = [
  MULTI_WINDOW_IPC_CHANNELS.CONFIRM_AUXILIARY_CLOSE,
  MULTI_WINDOW_IPC_CHANNELS.STAGE_AUXILIARY_BEFORE_UNLOAD_SYNC,
  MULTI_WINDOW_IPC_CHANNELS.BUS_POST
] as const

export function registerMultiWindowIpc(context: MultiWindowIpcContext): void {
  activeContext = context
  installDefaultWindowBusHub((busPost) => setMultiWindowIpcHandlers({ busPost }))
  for (const channel of INBOUND_INVOKE_CHANNELS) {
    ipcMain.removeHandler(channel)
  }
  for (const channel of INBOUND_SEND_CHANNELS) {
    ipcMain.removeAllListeners(channel)
  }

  ipcMain.handle(
    MULTI_WINDOW_IPC_CHANNELS.DETACH_SURFACE,
    async (event, spec: DetachedSurfaceSpec) => {
      requirePrimaryOwnerSender(event, MULTI_WINDOW_IPC_CHANNELS.DETACH_SURFACE)
      if (!ORCA_MULTI_WINDOW_ENABLED || !handlerSlots.detachSurface) {
        return {
          ok: false,
          reason: ORCA_MULTI_WINDOW_ENABLED ? 'not_initialized' : 'multi_window_disabled'
        }
      }
      return handlerSlots.detachSurface(event, spec)
    }
  )

  ipcMain.handle(
    MULTI_WINDOW_IPC_CHANNELS.REQUEST_REDOCK,
    async (event, slotKey: WindowSlotKey) => {
      requireWorkbenchSender(event, MULTI_WINDOW_IPC_CHANNELS.REQUEST_REDOCK)
      if (!ORCA_MULTI_WINDOW_ENABLED || !handlerSlots.requestRedock) {
        return {
          ok: false,
          reason: ORCA_MULTI_WINDOW_ENABLED ? 'not_initialized' : 'multi_window_disabled'
        }
      }
      return handlerSlots.requestRedock(event, slotKey)
    }
  )

  ipcMain.on(MULTI_WINDOW_IPC_CHANNELS.CONFIRM_AUXILIARY_CLOSE, (event, slotKey: WindowSlotKey) => {
    if (
      !assertAuxiliarySlotSender(event, slotKey, MULTI_WINDOW_IPC_CHANNELS.CONFIRM_AUXILIARY_CLOSE)
        .ok
    ) {
      return
    }
    if (ORCA_MULTI_WINDOW_ENABLED) {
      handlerSlots.confirmAuxiliaryClose?.(event, slotKey)
    }
  })

  ipcMain.handle(
    MULTI_WINDOW_IPC_CHANNELS.GET_AUXILIARY_UI,
    async (event, slotKey: WindowSlotKey) => {
      requireWorkbenchSender(event, MULTI_WINDOW_IPC_CHANNELS.GET_AUXILIARY_UI)
      return handlerSlots.getAuxiliaryUI ? handlerSlots.getAuxiliaryUI(event, slotKey) : null
    }
  )

  ipcMain.handle(
    MULTI_WINDOW_IPC_CHANNELS.PATCH_AUXILIARY_UI,
    async (event, slotKey: WindowSlotKey, patch: Partial<AuxiliaryWindowChromeState>) => {
      requireAuxiliarySlotSender(event, slotKey, MULTI_WINDOW_IPC_CHANNELS.PATCH_AUXILIARY_UI)
      await handlerSlots.patchAuxiliaryUI?.(event, slotKey, patch)
    }
  )

  ipcMain.handle(
    MULTI_WINDOW_IPC_CHANNELS.PATCH_WORKTREE_KEYED_PREFS,
    async (event, patch: WorktreeKeyedUIPreferencePatch) => {
      requireWorkbenchSender(event, MULTI_WINDOW_IPC_CHANNELS.PATCH_WORKTREE_KEYED_PREFS)
      await handlerSlots.patchWorktreeKeyedPrefs?.(event, patch)
    }
  )

  ipcMain.handle(
    MULTI_WINDOW_IPC_CHANNELS.GET_AUXILIARY_DECKS,
    async (event, slotKey: WindowSlotKey): Promise<AuxiliaryDeckGetResult> => {
      requireAuxiliarySlotSender(event, slotKey, MULTI_WINDOW_IPC_CHANNELS.GET_AUXILIARY_DECKS)
      return handlerSlots.getAuxiliaryDecks
        ? handlerSlots.getAuxiliaryDecks(event, slotKey)
        : { status: 'unavailable' }
    }
  )

  ipcMain.handle(
    MULTI_WINDOW_IPC_CHANNELS.PATCH_AUXILIARY_DECK,
    async (event, slotKey: WindowSlotKey, deck: unknown): Promise<AuxiliaryDeckPatchResult> => {
      requireAuxiliarySlotSender(event, slotKey, MULTI_WINDOW_IPC_CHANNELS.PATCH_AUXILIARY_DECK)
      return ORCA_MULTI_WINDOW_ENABLED && handlerSlots.patchAuxiliaryDeck
        ? handlerSlots.patchAuxiliaryDeck(event, slotKey, deck)
        : { status: 'skipped' }
    }
  )

  ipcMain.on(
    MULTI_WINDOW_IPC_CHANNELS.STAGE_AUXILIARY_BEFORE_UNLOAD_SYNC,
    (event, slotKey: WindowSlotKey, deck: unknown) => {
      const authorized = assertAuxiliarySlotSender(
        event,
        slotKey,
        MULTI_WINDOW_IPC_CHANNELS.STAGE_AUXILIARY_BEFORE_UNLOAD_SYNC
      ).ok
      event.returnValue =
        authorized && ORCA_MULTI_WINDOW_ENABLED && handlerSlots.stageAuxiliaryBeforeUnloadSync
          ? handlerSlots.stageAuxiliaryBeforeUnloadSync(event, slotKey, deck)
          : false
    }
  )

  ipcMain.handle(
    MULTI_WINDOW_IPC_CHANNELS.REQUEST_AUXILIARY_CONTENT_WIDTH,
    async (event, minWidth: number) => {
      requireWorkbenchSender(event, MULTI_WINDOW_IPC_CHANNELS.REQUEST_AUXILIARY_CONTENT_WIDTH)
      await handlerSlots.requestAuxiliaryContentWidth?.(event, minWidth)
    }
  )

  ipcMain.handle(MULTI_WINDOW_IPC_CHANNELS.ISSUE_DRAG_TOKEN, async (event) => {
    requireWorkbenchSender(event, MULTI_WINDOW_IPC_CHANNELS.ISSUE_DRAG_TOKEN)
    return handlerSlots.issueDragToken ? handlerSlots.issueDragToken(event) : null
  })

  ipcMain.handle(MULTI_WINDOW_IPC_CHANNELS.REVOKE_DRAG_TOKEN, async (event, token: string) => {
    requireWorkbenchSender(event, MULTI_WINDOW_IPC_CHANNELS.REVOKE_DRAG_TOKEN)
    await handlerSlots.revokeDragToken?.(event, token)
  })

  ipcMain.on(MULTI_WINDOW_IPC_CHANNELS.BUS_POST, (event, envelope: WindowBusEnvelope) => {
    if (!authorizeWorkbenchSender(event, MULTI_WINDOW_IPC_CHANNELS.BUS_POST).ok) {
      return
    }
    handlerSlots.busPost?.(event, envelope)
  })

  for (const listener of Array.from(contextReadyListeners)) {
    listener(context)
  }
}
