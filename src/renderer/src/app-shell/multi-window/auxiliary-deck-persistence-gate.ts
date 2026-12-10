import { flushClosingEditorBuffers } from '@/components/editor/save/flush/editor-pending-flush'
import { useAppStore } from '@/store/index'
import type { AppState } from '@/store/types'
import { callWindowRpc, subscribeWindowEvent } from '@/window-bus/window-bus-client'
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
import { isAuxiliaryDeckGetResult } from '../../../../shared/multi-window/window-bus-protocol'
import type {
  DetachedSurfaceKind,
  WindowSlotKey
} from '../../../../shared/multi-window/window-descriptor-types'

export {
  parseHydratableAuxiliaryDeckResponse,
  parsedAuxiliaryDeckHasItems,
  type HydratableAuxiliaryDeckResolution
}

const DECK_PERSIST_DEBOUNCE_MS = 300
const REDOCK_PRIMARY_RPC_TIMEOUT_MS = 2_800
const STAGE_UNLOAD_TOPIC = 'auxiliaryClose.stageUnload'
const RELEASE_UNLOAD_STAGE_TOPIC = 'auxiliaryClose.releaseUnloadStage'
const BEGIN_REDOCK_TOPIC = 'auxiliaryClose.beginRedock'
const FALLBACK_STAGE_TOPIC = 'auxiliaryClose.fallbackStage'
const REDOCK_SHIELD_EVENTS = ['keydown', 'beforeinput', 'paste', 'drop'] as const

type SlotPersistenceGate = {
  unlocked: boolean
  redockInFlight: boolean
  unloadStaged: boolean
  lastSaved: AuxiliaryEditorDeckRecord | null
}

const slotGates = new Map<WindowSlotKey, SlotPersistenceGate>()
const gateListeners = new Set<() => void>()
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

function notifyGateListeners(): void {
  gateListeners.forEach((listener) => listener())
}

function getOrCreateGate(slotKey: WindowSlotKey): SlotPersistenceGate {
  let gate = slotGates.get(slotKey)
  if (!gate) {
    gate = { unlocked: false, redockInFlight: false, unloadStaged: false, lastSaved: null }
    slotGates.set(slotKey, gate)
  }
  return gate
}

export function isAuxiliarySlotTransferBlocked(slotKey: WindowSlotKey): boolean {
  if (slotKey === 'primary') {
    return false
  }
  const gate = getOrCreateGate(slotKey)
  return !gate.unlocked || gate.redockInFlight || gate.unloadStaged
}

export function subscribeAuxiliarySlotTransferBlocked(listener: () => void): () => void {
  gateListeners.add(listener)
  return () => gateListeners.delete(listener)
}

export function lockAuxiliaryDeckPersistence(slotKey: WindowSlotKey): void {
  const gate = getOrCreateGate(slotKey)
  gate.unlocked = false
  gate.lastSaved = null
  notifyGateListeners()
}

export function unlockAuxiliaryDeckPersistence(
  slotKey: WindowSlotKey,
  baselineDeck: AuxiliaryEditorDeckRecord
): void {
  const gate = getOrCreateGate(slotKey)
  gate.unlocked = true
  gate.redockInFlight = false
  gate.unloadStaged = false
  gate.lastSaved = baselineDeck
  notifyGateListeners()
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

function flushEditorViewsAndReadState(): AppState {
  const current = useAppStore.getState()
  if (current.openFiles.length > 0) {
    flushClosingEditorBuffers(
      current,
      current.openFiles.map((file) => file.id)
    )
  }
  return useAppStore.getState()
}

export function installAuxiliaryDeckPersistence(slotKey: WindowSlotKey): () => void {
  if (slotKey === 'primary') {
    return () => {}
  }
  let timer: number | null = null
  let redockInFlight = false
  let releaseInputShield: (() => void) | null = null
  const canPersist = (s: AppState): boolean =>
    s.workspaceSessionReady && s.hydrationSucceeded && getOrCreateGate(slotKey).unlocked

  const setRedockInFlight = (next: boolean): void => {
    const gate = getOrCreateGate(slotKey)
    if (redockInFlight === next && gate.redockInFlight === next) {
      return
    }
    redockInFlight = next
    gate.redockInFlight = next
    notifyGateListeners()
    if (next) {
      const body = typeof document !== 'undefined' ? document.body : null
      const previousInert = body ? body.inert : false
      if (body) {
        body.inert = true
      }
      const blockInput = (event: Event): void => {
        event.preventDefault()
        event.stopImmediatePropagation()
      }
      for (const type of REDOCK_SHIELD_EVENTS) {
        window.addEventListener(type, blockInput, true)
      }
      releaseInputShield = () => {
        for (const type of REDOCK_SHIELD_EVENTS) {
          window.removeEventListener(type, blockInput, true)
        }
        if (body) {
          body.inert = previousInert
        }
      }
    } else {
      const release = releaseInputShield
      releaseInputShield = null
      release?.()
    }
  }

  const clearDebounce = (): boolean => {
    const had = timer !== null
    if (timer !== null) {
      window.clearTimeout(timer)
      timer = null
    }
    return had
  }

  const stageLiveDeckSync = (forceEvenIfUnchanged: boolean): AuxiliaryEditorDeckRecord | null => {
    const hadPendingDebounce = clearDebounce()
    const fresh = flushEditorViewsAndReadState()
    const gate = getOrCreateGate(slotKey)
    if (!canPersist(fresh)) {
      return null
    }
    const encoded = encodeAuxiliaryEditorDeckRecord(fresh)
    if (
      forceEvenIfUnchanged ||
      hadPendingDebounce ||
      gate.lastSaved === null ||
      !structuralValuesEqual(encoded, gate.lastSaved)
    ) {
      gate.lastSaved = encoded
      window.api?.windows?.stageAuxiliaryBeforeUnloadSync?.(slotKey, encoded)
    }
    return encoded
  }

  const flushAsync = (): void => {
    timer = null
    if (redockInFlight) {
      return
    }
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
    if (!redockInFlight && canPersist(s) && hasDeckDataChanged(s, p)) {
      clearDebounce()
      timer = window.setTimeout(flushAsync, DECK_PERSIST_DEBOUNCE_MS)
    }
  })

  const onBeforeUnload = (): void => {
    if (getOrCreateGate(slotKey).unlocked) {
      stageLiveDeckSync(false)
    }
  }

  const stopStageUnload = subscribeWindowEvent(STAGE_UNLOAD_TOPIC, (raw) => {
    if (isRecord(raw) && raw.slotKey === slotKey) {
      getOrCreateGate(slotKey).unloadStaged = true
      setRedockInFlight(false)
      notifyGateListeners()
      stageLiveDeckSync(true)
      window.api?.windows?.confirmAuxiliaryClose?.(slotKey)
    }
  })

  const stopReleaseUnload = subscribeWindowEvent(RELEASE_UNLOAD_STAGE_TOPIC, (raw) => {
    if (isRecord(raw) && raw.slotKey === slotKey) {
      getOrCreateGate(slotKey).unloadStaged = false
      notifyGateListeners()
    }
  })

  const stopFallbackStage = subscribeWindowEvent(FALLBACK_STAGE_TOPIC, (raw) => {
    if (isRecord(raw) && raw.slotKey === slotKey) {
      // Slot is terminally closing-after-redock: stage once, then keep persistence/transfers locked until window destroys.
      stageLiveDeckSync(true)
      lockAuxiliaryDeckPersistence(slotKey)
    }
  })

  const stopBeginRedock = subscribeWindowEvent(BEGIN_REDOCK_TOPIC, (raw) => {
    if (!isRecord(raw) || raw.slotKey !== slotKey || typeof raw.requestId !== 'number') {
      return
    }
    const requestId = raw.requestId
    const surfaceKind: DetachedSurfaceKind =
      raw.surfaceKind === 'tab-group' ? 'tab-group' : 'right-sidebar'
    setRedockInFlight(true)
    const liveDeck = stageLiveDeckSync(true)
    void (async () => {
      let durable = false
      try {
        let deckToAdopt: unknown = liveDeck
        if (liveDeck === null) {
          const persisted = await callWindowRpc(
            { kind: 'main' },
            'auxiliaryClose',
            'readSlotDeckForAdoption',
            [{ slotKey }],
            { timeoutMs: REDOCK_PRIMARY_RPC_TIMEOUT_MS }
          )
          if (!isAuxiliaryDeckGetResult(persisted) || persisted.status !== 'ok') {
            return
          }
          deckToAdopt = persisted.deck
        }
        const s = useAppStore.getState()
        const response = await callWindowRpc<{ durable?: boolean }>(
          { kind: 'unicast', windowId: 'win_primary' },
          'workbench',
          'adoptDetachedEditorTabs',
          [
            {
              slotKey,
              surfaceKind,
              deck: deckToAdopt,
              rightSidebarTab: s.rightSidebarTab,
              rightSidebarExplorerView: s.rightSidebarExplorerView
            }
          ],
          { timeoutMs: REDOCK_PRIMARY_RPC_TIMEOUT_MS }
        )
        durable = response?.durable === true
      } catch {
        durable = false
      } finally {
        const completion = await callWindowRpc<{ ok?: boolean; accepted?: boolean }>(
          { kind: 'main' },
          'auxiliaryClose',
          'completeRedock',
          [{ slotKey, requestId, durable }],
          { timeoutMs: REDOCK_PRIMARY_RPC_TIMEOUT_MS }
        ).catch(() => undefined)
        if (completion?.ok === true && completion.accepted === true) {
          lockAuxiliaryDeckPersistence(slotKey)
        } else {
          setRedockInFlight(false)
        }
      }
    })()
  })

  window.addEventListener('beforeunload', onBeforeUnload)
  return () => {
    window.removeEventListener('beforeunload', onBeforeUnload)
    setRedockInFlight(false)
    stopBeginRedock()
    stopFallbackStage()
    stopReleaseUnload()
    stopStageUnload()
    getOrCreateGate(slotKey).unloadStaged = false
    notifyGateListeners()
    stopStore()
    clearDebounce()
  }
}
