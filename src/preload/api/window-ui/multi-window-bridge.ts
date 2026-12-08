import { ipcRenderer } from 'electron'
import { ORCA_MULTI_WINDOW_ENABLED } from '../../../shared/multi-window/multi-window-switch'
import {
  MULTI_WINDOW_IPC_CHANNELS,
  type WindowBusEnvelope,
  type WorkspaceDragTokenRecord
} from '../../../shared/multi-window/window-bus-protocol'
import { parseWindowBootstrapArguments } from '../../../shared/multi-window/window-descriptor-types'
import type { PreloadApi } from '../../api-types'

const bootstrap = Object.freeze(parseWindowBootstrapArguments(process.argv))

export const multiWindowApi = {
  bootstrap,
  canDetachWindows: ORCA_MULTI_WINDOW_ENABLED && bootstrap.role === 'primary',
  detachSurface: (spec) => ipcRenderer.invoke(MULTI_WINDOW_IPC_CHANNELS.DETACH_SURFACE, spec),
  requestRedock: (slotKey) => ipcRenderer.invoke(MULTI_WINDOW_IPC_CHANNELS.REQUEST_REDOCK, slotKey),
  confirmAuxiliaryClose: (slotKey) => {
    ipcRenderer.send(MULTI_WINDOW_IPC_CHANNELS.CONFIRM_AUXILIARY_CLOSE, slotKey)
  },
  getAuxiliaryUI: (slotKey) =>
    ipcRenderer.invoke(MULTI_WINDOW_IPC_CHANNELS.GET_AUXILIARY_UI, slotKey),
  patchAuxiliaryUI: (slotKey, patch) =>
    ipcRenderer.invoke(MULTI_WINDOW_IPC_CHANNELS.PATCH_AUXILIARY_UI, slotKey, patch),
  patchWorktreeKeyedPrefs: (patch) =>
    ipcRenderer.invoke(MULTI_WINDOW_IPC_CHANNELS.PATCH_WORKTREE_KEYED_PREFS, patch),
  getAuxiliaryDecks: (slotKey) =>
    ipcRenderer.invoke(MULTI_WINDOW_IPC_CHANNELS.GET_AUXILIARY_DECKS, slotKey),
  patchAuxiliaryDeck: (slotKey, deck) =>
    ipcRenderer.invoke(MULTI_WINDOW_IPC_CHANNELS.PATCH_AUXILIARY_DECK, slotKey, deck),
  stageAuxiliaryBeforeUnloadSync: (slotKey, deck) => {
    if (!ORCA_MULTI_WINDOW_ENABLED || bootstrap.role !== 'auxiliary-workbench') {
      return false
    }
    // Queues ahead of confirmAuxiliaryClose/close on Electron's FIFO IPC pipe without blocking main via sendSync.
    ipcRenderer.send(MULTI_WINDOW_IPC_CHANNELS.STAGE_AUXILIARY_BEFORE_UNLOAD_SYNC, slotKey, deck)
    return true
  },
  requestAuxiliaryContentWidth: (minWidth) =>
    ipcRenderer.invoke(MULTI_WINDOW_IPC_CHANNELS.REQUEST_AUXILIARY_CONTENT_WIDTH, minWidth),
  issueDragToken: () => ipcRenderer.invoke(MULTI_WINDOW_IPC_CHANNELS.ISSUE_DRAG_TOKEN),
  revokeDragToken: (token) =>
    ipcRenderer.invoke(MULTI_WINDOW_IPC_CHANNELS.REVOKE_DRAG_TOKEN, token),
  onDragTokensSynced: (listener) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      tokens: readonly WorkspaceDragTokenRecord[]
    ): void => listener(tokens)
    ipcRenderer.on(MULTI_WINDOW_IPC_CHANNELS.DRAG_TOKENS_SYNCED, handler)
    return () => ipcRenderer.removeListener(MULTI_WINDOW_IPC_CHANNELS.DRAG_TOKENS_SYNCED, handler)
  },
  busPost: (envelope) => {
    ipcRenderer.send(MULTI_WINDOW_IPC_CHANNELS.BUS_POST, envelope)
  },
  onBusMessage: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, envelope: WindowBusEnvelope): void =>
      listener(envelope)
    ipcRenderer.on(MULTI_WINDOW_IPC_CHANNELS.BUS_MESSAGE, handler)
    return () => ipcRenderer.removeListener(MULTI_WINDOW_IPC_CHANNELS.BUS_MESSAGE, handler)
  }
} satisfies PreloadApi['windows']
