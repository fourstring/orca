import type { WorkspaceIdentity } from '../../../../../shared/window-ownership/window-claim-types'
import {
  sanitizeTabViewStateSnapshot,
  type TabViewStateHandoffEntryV1,
  type TabViewStateHandoffV1,
  type TabViewStateSnapshotV1
} from '../../../../../shared/window-ownership/tab-view-state-handoff'
import { useAppStore } from '@/store/index'
import type { AppState } from '@/store/types'
import {
  collectAddedFramedEditorTabs,
  discardClosedHandoffSlots,
  findOpenTargetTabAndFile,
  promoteMatchedHandoffSlot,
  pruneExpiredPendingSlots,
  settleRemoteViewStateHandoff,
  settleSlotRemoteOnce
} from './tab-view-state-handoff-apply-meta'
import { queryFramedTabViews, type ViewArrival } from './tab-view-state-handoff-query'

const PENDING_ENTRY_TTL_MS = 60_000
const APPLIED_GUARD_TTL_MS = 3_000

export type ReadyTabViewStateHandoff = {
  readonly status: 'ready'
  readonly transferId: string
  readonly seq: number
  readonly toDoc: string
  readonly entry: TabViewStateHandoffEntryV1
  readonly receivedAt: number
  styleApplied: boolean
  modeApplied: boolean
  matched: boolean
  remoteSettled: boolean
}

type PendingSlot =
  | ReadyTabViewStateHandoff
  | { readonly status: 'querying'; readonly timer: ReturnType<typeof setTimeout> }

/** Unmatched incoming handoffs (bounded 60s TTL) and in-flight queries. */
const pendingByKey = new Map<string, PendingSlot>()
// The query may time out before its reply or the corresponding push arrives.
const arrivals = new Map<string, ViewArrival>()
/** Confirmed layout-matched live-tab handoffs (settled on desktop, retained until mounted/closed/superseded). */
const matchedByKey = new Map<string, ReadyTabViewStateHandoff>()
const lastAcceptedSeqByKey = new Map<string, number>()
const appliedGuardByKey = new Map<string, number>()
const listenersByKey = new Map<string, Set<() => void>>()

export const tabViewHandoffStorageKey = (display: WorkspaceIdentity, tabId: string): string =>
  JSON.stringify([display, tabId])

function notifyKey(key: string): void {
  const listeners = listenersByKey.get(key)
  if (listeners) {
    Array.from(listeners).forEach((listener) => listener())
  }
}

const isReadyPending = (slot: PendingSlot): slot is ReadyTabViewStateHandoff =>
  slot.status === 'ready'

function promoteLiveSlot(
  key: string,
  slot: ReadyTabViewStateHandoff,
  display: WorkspaceIdentity,
  tabId: string,
  live: NonNullable<ReturnType<typeof findOpenTargetTabAndFile>>
): void {
  promoteMatchedHandoffSlot({
    key,
    slot,
    display,
    tabId,
    file: live.file,
    tab: live.tab,
    matchedByKey,
    clearPending: clearPendingSlot,
    onMismatch: () => discardTabViewStateHandoff(display, tabId)
  })
}

function clearPendingSlot(key: string): void {
  const existing = pendingByKey.get(key)
  if (existing?.status === 'querying') {
    clearTimeout(existing.timer)
  }
  pendingByKey.delete(key)
}

export function receiveTabViewStateHandoff(handoff: TabViewStateHandoffV1): void {
  if (!handoff || handoff.v !== 1 || !Array.isArray(handoff.entries)) {
    return
  }
  const now = Date.now()
  pruneExpiredPendingSlots(pendingByKey, isReadyPending, now, PENDING_ENTRY_TTL_MS)
  const state = useAppStore.getState()
  for (const entry of handoff.entries) {
    const sanitized = sanitizeTabViewStateSnapshot(entry)
    if (!sanitized) {
      continue
    }
    const seq = typeof entry.handoffSeq === 'number' ? entry.handoffSeq : handoff.seq
    const key = tabViewHandoffStorageKey(sanitized.ref.display, sanitized.ref.tabId)
    if (seq <= (lastAcceptedSeqByKey.get(key) ?? 0)) {
      continue
    }
    lastAcceptedSeqByKey.set(key, seq)
    clearPendingSlot(key)
    matchedByKey.delete(key)
    const arrival = arrivals.get(key)
    arrivals.delete(key)
    const slot: ReadyTabViewStateHandoff = {
      status: 'ready',
      transferId: handoff.transferId,
      seq,
      toDoc: handoff.toDoc,
      entry: { ...sanitized, handoffSeq: seq },
      receivedAt: now,
      styleApplied: false,
      modeApplied: false,
      matched: false,
      remoteSettled: false
    }
    if (arrival?.navigated) {
      settleSlotRemoteOnce(slot, 'discarded')
      continue
    }
    pendingByKey.set(key, slot)
    const live = findOpenTargetTabAndFile(state, sanitized.ref.display, sanitized.ref.tabId)
    if (live) {
      promoteLiveSlot(key, slot, sanitized.ref.display, sanitized.ref.tabId, live)
    }
    notifyKey(key)
  }
}

/** Reconcile newly arrived layout-frame tabs: apply Order-A handoffs immediately or batch-query Order-B. */
export function noteFramedEditorTabsAdded(
  beforeState: Pick<AppState, 'unifiedTabsByWorktree'>,
  afterState: Pick<AppState, 'openFiles' | 'unifiedTabsByWorktree'>,
  builtKeys: readonly string[]
): void {
  const added = collectAddedFramedEditorTabs(beforeState, afterState, builtKeys)
  queryFramedTabViews({
    added,
    arrivals,
    keyOf: tabViewHandoffStorageKey,
    onHandoff: receiveTabViewStateHandoff,
    start: (key, { display, tab, file }) => {
      const existing = pendingByKey.get(key)
      if (existing?.status === 'ready') {
        promoteLiveSlot(key, existing, display, tab.id, { file, tab })
        notifyKey(key)
        return false
      }
      return !existing && !matchedByKey.has(key)
    },
    wait: (key, timer) => pendingByKey.set(key, { status: 'querying', timer }),
    done: (key) => {
      if (pendingByKey.get(key)?.status === 'querying') {
        clearPendingSlot(key)
        notifyKey(key)
      }
    }
  })
}

export function subscribeTabViewStateHandoff(
  display: WorkspaceIdentity,
  tabId: string,
  listener: () => void
): () => void {
  const key = tabViewHandoffStorageKey(display, tabId)
  const listeners = listenersByKey.get(key) ?? new Set<() => void>()
  listenersByKey.set(key, listeners)
  listeners.add(listener)
  return () => {
    const current = listenersByKey.get(key)
    current?.delete(listener)
    if (current?.size === 0) {
      listenersByKey.delete(key)
    }
  }
}

export function peekTabViewStateHandoff(
  display: WorkspaceIdentity,
  tabId: string,
  expectedContentKey: string | null
): 'querying' | ReadyTabViewStateHandoff | null {
  const key = tabViewHandoffStorageKey(display, tabId)
  const slot = matchedByKey.get(key) ?? pendingByKey.get(key)
  if (!slot) {
    return null
  }
  if (slot.status === 'querying') {
    return 'querying'
  }
  if (!slot.matched && Date.now() - slot.receivedAt > PENDING_ENTRY_TTL_MS) {
    discardTabViewStateHandoff(display, tabId)
    return null
  }
  if (expectedContentKey && slot.entry.ref.contentKey !== expectedContentKey) {
    discardTabViewStateHandoff(display, tabId)
    return null
  }
  return slot
}

export function consumeTabViewStateHandoff(
  display: WorkspaceIdentity,
  tabId: string,
  transferId: string,
  seq: number
): void {
  const key = tabViewHandoffStorageKey(display, tabId)
  const matched = matchedByKey.get(key)
  const pending = pendingByKey.get(key)
  const slot = matched ?? (pending?.status === 'ready' ? pending : undefined)
  if (slot && slot.transferId === transferId && slot.seq === seq) {
    matchedByKey.delete(key)
    if (pending?.status === 'ready' && pending.transferId === transferId && pending.seq === seq) {
      pendingByKey.delete(key)
    }
  }
  appliedGuardByKey.set(key, Date.now() + APPLIED_GUARD_TTL_MS)
  if (slot) {
    settleSlotRemoteOnce(slot, 'consumed')
  } else {
    settleRemoteViewStateHandoff(transferId, seq, display, tabId, 'consumed')
  }
}

/** Discards pending position handoff without reverting any already-applied explicit diffStyle. */
export function discardTabViewStateHandoff(display: WorkspaceIdentity, tabId: string): void {
  const key = tabViewHandoffStorageKey(display, tabId)
  const arrival = arrivals.get(key)
  if (arrival) {
    arrival.navigated = true
  }
  const matched = matchedByKey.get(key)
  const slot = pendingByKey.get(key)
  if (!matched && !slot) {
    return
  }
  matchedByKey.delete(key)
  clearPendingSlot(key)
  const ready = matched ?? (slot?.status === 'ready' ? slot : undefined)
  if (ready) {
    settleSlotRemoteOnce(ready, 'discarded')
  }
}

export function hasPendingOrAppliedViewStateHandoff(
  display: WorkspaceIdentity,
  tabId: string
): boolean {
  const key = tabViewHandoffStorageKey(display, tabId)
  if (matchedByKey.has(key) || pendingByKey.has(key)) {
    return true
  }
  const guardUntil = appliedGuardByKey.get(key)
  if (guardUntil === undefined) {
    return false
  }
  if (guardUntil <= Date.now()) {
    appliedGuardByKey.delete(key)
    return false
  }
  return true
}

export function readUnconsumedHandoffSnapshotForCapture(
  display: WorkspaceIdentity,
  tabId: string,
  expectedContentKey: string | null
): TabViewStateSnapshotV1 | null {
  const slot = peekTabViewStateHandoff(display, tabId, expectedContentKey)
  if (!slot || slot === 'querying') {
    return null
  }
  const { handoffSeq: _seq, ...snapshot } = slot.entry
  return snapshot
}

export function discardClosedTabViewStateHandoffs(
  beforeTabs: AppState['unifiedTabsByWorktree'],
  afterTabs: AppState['unifiedTabsByWorktree']
): void {
  discardClosedHandoffSlots({
    beforeTabs,
    afterTabs,
    arrivals,
    matchedByKey,
    pendingByKey,
    isReady: isReadyPending,
    clearPending: clearPendingSlot
  })
}

export function resetTabViewStateHandoffStore(): void {
  for (const key of Array.from(pendingByKey.keys())) {
    clearPendingSlot(key)
  }
  matchedByKey.clear()
  arrivals.clear()
  lastAcceptedSeqByKey.clear()
  appliedGuardByKey.clear()
}
