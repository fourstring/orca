import type { IpcMainEvent, IpcMainInvokeEvent } from 'electron'
import { LOCAL_EXECUTION_HOST_ID } from '../../shared/execution-host/execution-host'
import {
  MULTI_WINDOW_IPC_CHANNELS,
  type AuxiliaryDeckGetResult
} from '../../shared/multi-window/window-bus-protocol'
import type { WindowSlotKey } from '../../shared/multi-window/window-descriptor-types'
import {
  getAuxiliaryEditorDeck,
  patchAuxiliaryEditorDeck
} from '../persistence/loading-store/workspace-sessions/auxiliary-editor-deck-operations'
import type { Store } from '../persistence/loading-store/store'
import { isFrozenOrcadSourceSessionPartition } from '../persistence/migrating-orcad-catalog/source/catalog/orcad-source-visibility'
import { isWslMoveWindowWriteHeld } from '../persistence/moving-wsl-projects/quiescence/wsl-move-window-write-hold'
import {
  assertAuxiliarySlotSender,
  requireAuxiliarySlotSender
} from '../window/registry/window-sender-trust-registry'
import { setMultiWindowIpcHandlers } from './register-multi-window-ipc'

export function registerMultiWindowSessionHandlers(
  store: Store,
  isFenced?: (hostId?: string | null) => boolean
): () => void {
  const checkFenced =
    isFenced ??
    ((hostId?: string | null): boolean =>
      isFrozenOrcadSourceSessionPartition(store, hostId) || isWslMoveWindowWriteHeld())

  return setMultiWindowIpcHandlers({
    getAuxiliaryDecks: (
      event: IpcMainInvokeEvent,
      slotKey: WindowSlotKey
    ): AuxiliaryDeckGetResult => {
      requireAuxiliarySlotSender(event, slotKey, MULTI_WINDOW_IPC_CHANNELS.GET_AUXILIARY_DECKS)
      return checkFenced(LOCAL_EXECUTION_HOST_ID)
        ? { status: 'fenced' }
        : { status: 'ok', deck: getAuxiliaryEditorDeck(store, slotKey) }
    },
    patchAuxiliaryDeck: (event: IpcMainInvokeEvent, slotKey: WindowSlotKey, deck: unknown) => {
      requireAuxiliarySlotSender(event, slotKey, MULTI_WINDOW_IPC_CHANNELS.PATCH_AUXILIARY_DECK)
      if (checkFenced(LOCAL_EXECUTION_HOST_ID)) {
        return { status: 'skipped' as const }
      }
      return {
        status: patchAuxiliaryEditorDeck(store, slotKey, deck)
          ? ('applied' as const)
          : ('skipped' as const)
      }
    },
    stageAuxiliaryBeforeUnloadSync: (
      event: IpcMainEvent,
      slotKey: WindowSlotKey,
      deck: unknown
    ): boolean => {
      if (
        !assertAuxiliarySlotSender(
          event,
          slotKey,
          MULTI_WINDOW_IPC_CHANNELS.STAGE_AUXILIARY_BEFORE_UNLOAD_SYNC
        ).ok ||
        checkFenced(LOCAL_EXECUTION_HOST_ID)
      ) {
        return false
      }
      const staged = patchAuxiliaryEditorDeck(store, slotKey, deck)
      if (staged && typeof store.flushPendingOrThrowAsync === 'function') {
        void store.flushPendingOrThrowAsync({ drainToStableGeneration: false }).catch((error) => {
          console.error('[multi-window-session] Failed to flush staged auxiliary deck:', error)
        })
      }
      return staged
    }
  })
}
