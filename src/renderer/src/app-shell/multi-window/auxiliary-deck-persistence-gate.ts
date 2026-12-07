import { useAppStore } from '@/store/index'
import type { AppState } from '@/store/types'
import { structuralValuesEqual } from '../../../../shared/collections/structural-value-equality'
import {
  parseHydratableAuxiliaryDeckResponse,
  parsedAuxiliaryDeckHasItems,
  type HydratableAuxiliaryDeckResolution
} from '../../../../shared/multi-window/auxiliary-deck-hydration-resolution'
import {
  encodeAuxiliaryEditorDeckRecord,
  type AuxiliaryEditorDeckRecord
} from '../../../../shared/multi-window/auxiliary-editor-deck-types'
import type { WindowSlotKey } from '../../../../shared/multi-window/window-descriptor-types'

export {
  parseHydratableAuxiliaryDeckResponse,
  parsedAuxiliaryDeckHasItems,
  type HydratableAuxiliaryDeckResolution
}

const DECK_PERSIST_DEBOUNCE_MS = 300

type SlotPersistenceGate = {
  unlocked: boolean
  lastSaved: AuxiliaryEditorDeckRecord | null
}

const slotGates = new Map<WindowSlotKey, SlotPersistenceGate>()

function getOrCreateGate(slotKey: WindowSlotKey): SlotPersistenceGate {
  let gate = slotGates.get(slotKey)
  if (!gate) {
    gate = { unlocked: false, lastSaved: null }
    slotGates.set(slotKey, gate)
  }
  return gate
}

export function lockAuxiliaryDeckPersistence(slotKey: WindowSlotKey): void {
  const gate = getOrCreateGate(slotKey)
  gate.unlocked = false
  gate.lastSaved = null
}

export function unlockAuxiliaryDeckPersistence(
  slotKey: WindowSlotKey,
  baselineDeck: AuxiliaryEditorDeckRecord
): void {
  const gate = getOrCreateGate(slotKey)
  gate.unlocked = true
  gate.lastSaved = baselineDeck
}

const hasDeckDataChanged = (s: AppState, p: AppState): boolean =>
  s.openFiles !== p.openFiles ||
  s.editorDrafts !== p.editorDrafts ||
  s.activeFileIdByWorktree !== p.activeFileIdByWorktree ||
  s.unifiedTabsByWorktree !== p.unifiedTabsByWorktree ||
  s.groupsByWorktree !== p.groupsByWorktree ||
  s.layoutByWorktree !== p.layoutByWorktree ||
  s.activeGroupIdByWorktree !== p.activeGroupIdByWorktree ||
  s.activeTabIdByWorktree !== p.activeTabIdByWorktree

export function installAuxiliaryDeckPersistence(slotKey: WindowSlotKey): () => void {
  if (slotKey === 'primary') {
    return () => {}
  }
  let timer: number | null = null
  const canPersist = (s: AppState): boolean =>
    s.workspaceSessionReady && s.hydrationSucceeded && getOrCreateGate(slotKey).unlocked

  const flushAsync = (): void => {
    timer = null
    const s = useAppStore.getState()
    const gate = getOrCreateGate(slotKey)
    if (!canPersist(s)) {
      return
    }
    const encoded = encodeAuxiliaryEditorDeckRecord(s)
    if (gate.lastSaved !== null && structuralValuesEqual(encoded, gate.lastSaved)) {
      return
    }
    gate.lastSaved = encoded
    void window.api?.windows?.patchAuxiliaryDeck?.(slotKey, encoded).catch(() => {})
  }

  const stopStore = useAppStore.subscribe((s, p) => {
    if (canPersist(s) && hasDeckDataChanged(s, p)) {
      if (timer !== null) {
        window.clearTimeout(timer)
      }
      timer = window.setTimeout(flushAsync, DECK_PERSIST_DEBOUNCE_MS)
    }
  })

  const onBeforeUnload = (): void => {
    const hadPendingDebounce = timer !== null
    if (timer !== null) {
      window.clearTimeout(timer)
      timer = null
    }
    const s = useAppStore.getState()
    const gate = getOrCreateGate(slotKey)
    if (!canPersist(s)) {
      return
    }
    const encoded = encodeAuxiliaryEditorDeckRecord(s)
    if (
      !hadPendingDebounce &&
      gate.lastSaved !== null &&
      structuralValuesEqual(encoded, gate.lastSaved)
    ) {
      return
    }
    gate.lastSaved = encoded
    window.api?.windows?.stageAuxiliaryBeforeUnloadSync?.(slotKey, encoded)
  }

  window.addEventListener('beforeunload', onBeforeUnload)
  return () => {
    window.removeEventListener('beforeunload', onBeforeUnload)
    stopStore()
    if (timer !== null) {
      window.clearTimeout(timer)
    }
  }
}
