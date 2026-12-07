import { structuralValuesEqual } from '../../../../shared/collections/structural-value-equality'
import {
  AUXILIARY_EDITOR_DECK_KEYS,
  filterAuxiliaryEditorDeck,
  filterAuxiliaryEditorDeckWorkspaces,
  isAuxiliaryEditorDeckRecordEmpty,
  isTeammateAuxiliaryEditorId,
  isTeammateAuxiliaryWorkspaceKey,
  mapAuxiliaryEditorDecks,
  remapAuxiliaryDeckEditorFileId,
  withoutTeammateAuxiliaryDeck,
  withoutTeammateAuxiliaryDecks,
  type AuxiliaryEditorDeckMapper,
  type AuxiliaryEditorDecksBySlot
} from '../../../../shared/multi-window/auxiliary-editor-deck-persistence'
import {
  auxiliaryEditorDeckRecordSchema,
  type AuxiliaryEditorDeckRecord
} from '../../../../shared/multi-window/auxiliary-editor-deck-types'
import {
  isWindowSlotKey,
  type WindowSlotKey
} from '../../../../shared/multi-window/window-descriptor-types'
import {
  LOCAL_EXECUTION_HOST_ID,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import { invalidateLocalWorktreeMetadataPruneInputs } from '../../../workspaces/catalog/local-worktree-metadata-prune-gate'
import { WORKSPACE_SESSION_DOMAINS } from '../../workspace-session-domains'
import { scheduleSave, type WriteSchedulingOperations } from '../profile-writing/write-scheduling'
import type { Store } from '../store'
import type { StoreRuntimeState } from '../store-runtime-state'
import { pruneAuxiliaryEditorDecksForHost } from './auxiliary-editor-deck-pruning'
import { forgetHeldLayouts } from './held-layouts'

export {
  AUXILIARY_EDITOR_DECK_KEYS,
  filterAuxiliaryEditorDeck,
  filterAuxiliaryEditorDeckWorkspaces,
  isAuxiliaryEditorDeckRecordEmpty,
  isTeammateAuxiliaryEditorId,
  isTeammateAuxiliaryWorkspaceKey,
  mapAuxiliaryEditorDecks,
  remapAuxiliaryDeckEditorFileId,
  withoutTeammateAuxiliaryDeck,
  withoutTeammateAuxiliaryDecks,
  type AuxiliaryEditorDeckMapper,
  type AuxiliaryEditorDecksBySlot
}
export {
  collectAuxiliaryEditorDeckWorkspaceKeys,
  matchesAuxiliaryDeckWorkspaceOwner,
  pruneAuxiliaryEditorDecksForHost,
  pruneAuxiliaryEditorDecksForOwners,
  type AuxiliaryDeckHostPruneState
} from './auxiliary-editor-deck-pruning'

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

export function getAuxiliaryEditorDeck(
  store: Pick<Store, 'getWorkspaceSession'>,
  slotKey: WindowSlotKey
): AuxiliaryEditorDeckRecord | null {
  const raw =
    isWindowSlotKey(slotKey) && slotKey !== 'primary'
      ? store.getWorkspaceSession(LOCAL_EXECUTION_HOST_ID).auxiliaryEditorDecksBySlot?.[slotKey]
      : undefined
  const sanitized = raw ? withoutTeammateAuxiliaryDeck(raw) : null
  return sanitized && !isAuxiliaryEditorDeckRecordEmpty(sanitized) ? sanitized : null
}

export function patchAuxiliaryEditorDeck(
  store: Pick<Store, 'getWorkspaceSession' | 'patchWorkspaceSession'>,
  slotKey: WindowSlotKey,
  deck: unknown
): boolean {
  if (!isWindowSlotKey(slotKey) || slotKey === 'primary') {
    return false
  }
  let resolved: AuxiliaryEditorDeckRecord | null = null
  if (deck !== null && deck !== undefined) {
    if (!isPlainRecord(deck)) {
      return false
    }
    if (Object.keys(deck).length > 0) {
      if (!AUXILIARY_EDITOR_DECK_KEYS.some((key) => Object.hasOwn(deck, key))) {
        return false
      }
      const parsed = auxiliaryEditorDeckRecordSchema.safeParse(deck)
      if (!parsed.success) {
        return false
      }
      const sanitized = withoutTeammateAuxiliaryDeck(parsed.data)
      resolved = isAuxiliaryEditorDeckRecordEmpty(sanitized) ? null : sanitized
    }
  }
  const existing = store.getWorkspaceSession(LOCAL_EXECUTION_HOST_ID).auxiliaryEditorDecksBySlot
  const nextDecks: AuxiliaryEditorDecksBySlot =
    resolved === null
      ? Object.fromEntries(Object.entries(existing ?? {}).filter(([key]) => key !== slotKey))
      : { ...existing, [slotKey]: resolved }
  if (existing !== undefined && structuralValuesEqual(existing, nextDecks)) {
    return true
  }
  // Write explicit {} tombstone when last slot clears so preserveRuntimeAuthoredWorkspaceSessionFields never resurrects prior decks.
  store.patchWorkspaceSession({ auxiliaryEditorDecksBySlot: nextDecks }, LOCAL_EXECUTION_HOST_ID, {
    workspaces: new Set()
  })
  return true
}

export function removePersistedWorkspaceSessionHost(
  runtime: Pick<StoreRuntimeState, 'state' | 'heldLayouts'>,
  scheduling: WriteSchedulingOperations,
  hostId: ExecutionHostId
): void {
  if (hostId === LOCAL_EXECUTION_HOST_ID) {
    return
  }
  const partitions = runtime.state.workspaceSessionsByHostId
  const removedPartition = partitions?.[hostId]
  const prevDecks = runtime.state.workspaceSession.auxiliaryEditorDecksBySlot
  const nextDecks = pruneAuxiliaryEditorDecksForHost(prevDecks, runtime.state, hostId, {
    removedPartition
  })
  const decksChanged = nextDecks !== prevDecks
  if (!removedPartition && !decksChanged) {
    return
  }
  if (partitions && removedPartition !== undefined) {
    const { [hostId]: _removed, ...remaining } = partitions
    runtime.state.workspaceSessionsByHostId = remaining
  }
  if (decksChanged) {
    runtime.state.workspaceSession = {
      ...runtime.state.workspaceSession,
      auxiliaryEditorDecksBySlot: nextDecks
    }
  }
  forgetHeldLayouts(runtime, (heldHostId) => heldHostId === hostId)
  invalidateLocalWorktreeMetadataPruneInputs('session-host-removed')
  if (removedPartition !== undefined) {
    scheduleSave(scheduling, [WORKSPACE_SESSION_DOMAINS[1]], hostId)
  }
  if (decksChanged) {
    scheduleSave(scheduling, [WORKSPACE_SESSION_DOMAINS[0]], LOCAL_EXECUTION_HOST_ID)
  }
}
