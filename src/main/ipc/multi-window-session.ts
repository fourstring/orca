import type { IpcMainEvent, IpcMainInvokeEvent } from 'electron'
import { LOCAL_EXECUTION_HOST_ID } from '../../shared/execution-host/execution-host'
import {
  MULTI_WINDOW_IPC_CHANNELS,
  type AuxiliaryDeckGetResult
} from '../../shared/multi-window/window-bus-protocol'
import {
  isWindowSlotKey,
  type WindowSlotKey
} from '../../shared/multi-window/window-descriptor-types'
import {
  getAuxiliaryEditorDeck,
  patchAuxiliaryEditorDeck
} from '../persistence/loading-store/workspace-sessions/auxiliary-editor-deck-operations'
import type { Store } from '../persistence/loading-store/store'
import { isFrozenOrcadSourceSessionPartition } from '../persistence/migrating-orcad-catalog/source/catalog/orcad-source-visibility'
import { isWslMoveWindowWriteHeld } from '../persistence/moving-wsl-projects/quiescence/wsl-move-window-write-hold'
import {
  isAuxiliarySlotDeckWriteBlocked,
  setAuxiliaryDeckPersistencePort
} from '../window/registry/auxiliary-close-coordinator'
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

  const readAuxiliaryDeck = (slotKey: WindowSlotKey): AuxiliaryDeckGetResult =>
    checkFenced(LOCAL_EXECUTION_HOST_ID)
      ? { status: 'fenced' }
      : { status: 'ok', deck: getAuxiliaryEditorDeck(store, slotKey) }

  const writeAuxiliaryDeck = (slotKey: WindowSlotKey, deck: unknown): boolean =>
    !checkFenced(LOCAL_EXECUTION_HOST_ID) && patchAuxiliaryEditorDeck(store, slotKey, deck)

  const flushDeckIfPossible = async (): Promise<void> => {
    if (typeof store.flushPendingOrThrowAsync === 'function') {
      await store.flushPendingOrThrowAsync({ drainToStableGeneration: false }).catch((error) => {
        console.error('[multi-window-session] Failed to flush auxiliary deck:', error)
      })
    }
  }

  const unregisterDeckPort = setAuxiliaryDeckPersistencePort({
    listAuxiliaryDeckSlots: () =>
      Object.keys(
        store.getWorkspaceSession(LOCAL_EXECUTION_HOST_ID).auxiliaryEditorDecksBySlot ?? {}
      ).filter((key): key is WindowSlotKey => isWindowSlotKey(key) && key !== 'primary'),
    readAuxiliaryDeck,
    clearAuxiliaryDeck: async (slotKey: WindowSlotKey): Promise<boolean> => {
      const cleared = writeAuxiliaryDeck(slotKey, {})
      if (cleared) {
        await flushDeckIfPossible()
      }
      return cleared
    }
  })

  const unregisterIpc = setMultiWindowIpcHandlers({
    getAuxiliaryDecks: (
      event: IpcMainInvokeEvent,
      slotKey: WindowSlotKey
    ): AuxiliaryDeckGetResult => {
      requireAuxiliarySlotSender(event, slotKey, MULTI_WINDOW_IPC_CHANNELS.GET_AUXILIARY_DECKS)
      return readAuxiliaryDeck(slotKey)
    },
    patchAuxiliaryDeck: (event: IpcMainInvokeEvent, slotKey: WindowSlotKey, deck: unknown) => {
      requireAuxiliarySlotSender(event, slotKey, MULTI_WINDOW_IPC_CHANNELS.PATCH_AUXILIARY_DECK)
      if (isAuxiliarySlotDeckWriteBlocked(slotKey)) {
        return { status: 'skipped' as const }
      }
      return {
        status: writeAuxiliaryDeck(slotKey, deck) ? ('applied' as const) : ('skipped' as const)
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
        isAuxiliarySlotDeckWriteBlocked(slotKey) ||
        checkFenced(LOCAL_EXECUTION_HOST_ID)
      ) {
        return false
      }
      const staged = patchAuxiliaryEditorDeck(store, slotKey, deck)
      if (staged) {
        void flushDeckIfPossible()
      }
      return staged
    }
  })

  return () => {
    unregisterIpc()
    unregisterDeckPort()
  }
}
