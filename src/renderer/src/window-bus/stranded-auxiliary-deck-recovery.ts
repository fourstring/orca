import { shouldPersistWorkspaceSession } from '@/lib/workspace/persistence/workspace-session'
import { useAppStore } from '@/store/index'
import {
  isAuxiliaryEditorDeckRecordEmpty,
  withoutTeammateAuxiliaryDeck
} from '../../../shared/multi-window/auxiliary-editor-deck-persistence'
import {
  auxiliaryEditorDeckRecordSchema,
  type AuxiliaryEditorDeckRecord
} from '../../../shared/multi-window/auxiliary-editor-deck-types'
import { ORCA_MULTI_WINDOW_DISABLED_AT_BUILD } from '../../../shared/multi-window/multi-window-switch'
import {
  isWindowSlotKey,
  type WindowSlotKey
} from '../../../shared/multi-window/window-descriptor-types'
import { callWindowRpc, isWindowBusError, subscribeWindowEvent } from './window-bus-client'
import { useWindowTopologyStore, type WindowTopologyState } from './window-topology-store'

const DOCK_PRIMARY_SURFACE_TOPIC = 'auxiliaryClose.dockPrimarySurface'
const AUXILIARY_CLOSE_RPC_NAMESPACE = 'auxiliaryClose'
const STRANDED_RECOVERY_RETRY_DELAY_MS = 500
const MAX_STRANDED_RECOVERY_ATTEMPTS = 2

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

function collectLiveAuxiliarySlots(topology: WindowTopologyState): Set<WindowSlotKey> {
  const slots = new Set<WindowSlotKey>()
  for (const entry of Object.values(topology.windowsById)) {
    if (entry?.role === 'auxiliary-workbench' && entry.slotKey !== 'primary') {
      slots.add(entry.slotKey)
    }
  }
  return slots
}

export function createPrimaryDetachedSurfaceRedockSync(deps: {
  adoptStrandedDeck: (deck: AuxiliaryEditorDeckRecord) => Promise<void>
  flushDurableCheckpoint: () => Promise<boolean>
}): () => void {
  if (
    ORCA_MULTI_WINDOW_DISABLED_AT_BUILD ||
    typeof window === 'undefined' ||
    window.api?.windows?.canDetachWindows !== true
  ) {
    return () => {}
  }
  let active = true
  let coldStartChecked = false
  let recoveryInFlight = false
  let pendingRerun = false
  let recoveryAttempts = 0
  let retryTimer: ReturnType<typeof globalThis.setTimeout> | null = null
  let stopAppStore: (() => void) | null = null
  let knownLiveAuxSlots = collectLiveAuxiliarySlots(useWindowTopologyStore.getState())

  const clearRetryTimer = (): void => {
    if (retryTimer !== null) {
      globalThis.clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  const stopAppStoreWatcher = (): void => {
    stopAppStore?.()
    stopAppStore = null
  }

  const stopDockSurface = subscribeWindowEvent(DOCK_PRIMARY_SURFACE_TOPIC, (raw) => {
    if (active && isRecord(raw) && raw.surfaceKind === 'right-sidebar') {
      useAppStore.getState().markRightSidebarDocked({ open: true })
    }
  })

  const executeStrandedRecovery = async (): Promise<void> => {
    if (!active || recoveryInFlight) {
      if (active) {
        pendingRerun = true
      }
      return
    }
    recoveryInFlight = true
    recoveryAttempts += 1
    try {
      const rawEntries = await callWindowRpc<unknown>(
        { kind: 'main' },
        AUXILIARY_CLOSE_RPC_NAMESPACE,
        'listStrandedDecks'
      )
      if (!active || !Array.isArray(rawEntries) || rawEntries.length === 0) {
        return
      }
      const clearedSlots: WindowSlotKey[] = []
      let adoptedAny = false
      for (const item of rawEntries) {
        if (!isRecord(item) || !isWindowSlotKey(item.slotKey) || item.slotKey === 'primary') {
          continue
        }
        const parsed = auxiliaryEditorDeckRecordSchema.safeParse(item.deck)
        if (!parsed.success) {
          continue
        }
        const sanitized = withoutTeammateAuxiliaryDeck(parsed.data)
        if (!isAuxiliaryEditorDeckRecordEmpty(sanitized)) {
          await deps.adoptStrandedDeck(sanitized)
          adoptedAny = true
        }
        clearedSlots.push(item.slotKey)
      }
      if (clearedSlots.length === 0 || !active) {
        return
      }
      if ((adoptedAny && !(await deps.flushDurableCheckpoint())) || !active) {
        return
      }
      for (const slotKey of clearedSlots) {
        await callWindowRpc({ kind: 'main' }, AUXILIARY_CLOSE_RPC_NAMESPACE, 'clearStrandedDeck', [
          { slotKey }
        ]).catch(() => false)
      }
    } catch (err) {
      if (
        active &&
        recoveryAttempts < MAX_STRANDED_RECOVERY_ATTEMPTS &&
        !(isWindowBusError(err) && err.code === 'HANDLER_ERROR')
      ) {
        clearRetryTimer()
        retryTimer = globalThis.setTimeout(() => {
          retryTimer = null
          if (active) {
            void executeStrandedRecovery()
          }
        }, STRANDED_RECOVERY_RETRY_DELAY_MS)
      }
    } finally {
      recoveryInFlight = false
      if (active && pendingRerun) {
        pendingRerun = false
        recoveryAttempts = 0
        void executeStrandedRecovery()
      }
    }
  }

  const triggerStrandedRecovery = (): void => {
    if (!active || !shouldPersistWorkspaceSession(useAppStore.getState())) {
      return
    }
    clearRetryTimer()
    recoveryAttempts = 0
    void executeStrandedRecovery()
  }

  const checkColdStartStrandedRecovery = (): void => {
    if (
      !active ||
      coldStartChecked ||
      !shouldPersistWorkspaceSession(useAppStore.getState()) ||
      !useWindowTopologyStore.getState().coldStartRestoreSettled
    ) {
      return
    }
    coldStartChecked = true
    stopAppStoreWatcher()
    triggerStrandedRecovery()
  }

  checkColdStartStrandedRecovery()
  if (!coldStartChecked) {
    stopAppStore = useAppStore.subscribe(() => checkColdStartStrandedRecovery())
  }

  const stopTopology = useWindowTopologyStore.subscribe((topology) => {
    const nextAuxSlots = collectLiveAuxiliarySlots(topology)
    let disappeared = false
    for (const slot of knownLiveAuxSlots) {
      if (!nextAuxSlots.has(slot)) {
        disappeared = true
      }
    }
    knownLiveAuxSlots = nextAuxSlots
    if (!coldStartChecked) {
      checkColdStartStrandedRecovery()
    } else if (disappeared) {
      triggerStrandedRecovery()
    }
  })

  return () => {
    active = false
    clearRetryTimer()
    stopTopology()
    stopAppStoreWatcher()
    stopDockSurface()
  }
}
