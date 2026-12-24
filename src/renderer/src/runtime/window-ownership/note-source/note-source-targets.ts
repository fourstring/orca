import { useCallback, useSyncExternalStore } from 'react'
import type { DiffCommentOwner } from '@/store/slices/diff-comments/diff-comment-owner'
import type { WindowReceipt } from '../../../../../shared/window-ownership/window-request'
import {
  resolveNoteSourceRoutingMode,
  sameNoteDisplay,
  type NoteOwnerDisplay
} from './note-source-display'
import {
  freezeNoteOwnerDisplay,
  normalizeDesktopNoteTargets,
  type DesktopNoteTargetItem,
  type DesktopNoteTargetsSnapshot
} from './note-source-target-identity'

export {
  desktopNoteTargetKey,
  desktopNoteTargetRowPaneKey,
  isDesktopNoteTargetSelectable,
  normalizeDesktopNoteTargets,
  type DesktopNoteTargetItem,
  type DesktopNoteTargetsSnapshot
} from './note-source-target-identity'

export const LIST_NOTE_TARGETS_BUDGET_MS = 2500

type TargetDiscoverySession = {
  readonly sessionId: string
  owner: DiffCommentOwner
  ownerKey: string
  display: NoteOwnerDisplay
  disposed: boolean
  fetchSeq: number
  revealedEligible: boolean
  onReadyWithEligibleTargets?: () => void
  snapshot: DesktopNoteTargetsSnapshot
  readonly listeners: Set<() => void>
}

const EMPTY_TARGETS_SNAPSHOT: DesktopNoteTargetsSnapshot = Object.freeze({
  status: 'loading',
  items: Object.freeze([]),
  partial: false,
  display: null,
  refreshing: false
})
const noopUnsubscribe = (): void => {}
const getEmptyTargetsSnapshot = (): DesktopNoteTargetsSnapshot => EMPTY_TARGETS_SNAPSHOT

const sessions = new Map<string, TargetDiscoverySession>()
const pendingListeners = new Map<string, Set<() => void>>()

function emitSession(session: TargetDiscoverySession): void {
  for (const listener of session.listeners) {
    listener()
  }
}

async function runSessionFetch(session: TargetDiscoverySession): Promise<void> {
  const requests = typeof window !== 'undefined' ? window.api?.ownership?.requests : undefined
  if (!requests) {
    if (!session.disposed) {
      session.snapshot = Object.freeze({
        status: 'error',
        items: Object.freeze([]),
        partial: false,
        display: null,
        errorReason: 'unsupported',
        refreshing: false
      })
      emitSession(session)
    }
    return
  }
  const seq = ++session.fetchSeq
  const queryDisplay = freezeNoteOwnerDisplay(session.display)
  let receipt: WindowReceipt
  try {
    const id = requests.nextId()
    receipt = await requests.listNoteTargets({
      v: 1,
      id,
      budgetMs: LIST_NOTE_TARGETS_BUDGET_MS,
      display: queryDisplay,
      op: 'listNoteTargets'
    })
  } catch {
    if (
      session.disposed ||
      session.fetchSeq !== seq ||
      sessions.get(session.sessionId) !== session
    ) {
      return
    }
    session.snapshot = Object.freeze({
      status: 'error',
      items: Object.freeze([]),
      partial: false,
      display: null,
      errorReason: 'unavailable',
      refreshing: false
    })
    emitSession(session)
    return
  }
  if (session.disposed || session.fetchSeq !== seq || sessions.get(session.sessionId) !== session) {
    return
  }
  if (receipt.status === 'targets') {
    const items = normalizeDesktopNoteTargets(receipt.items, queryDisplay)
    session.snapshot = Object.freeze({
      status: 'ready',
      items,
      partial: receipt.partial,
      display: queryDisplay,
      refreshing: false
    })
    emitSession(session)
    if (!session.revealedEligible && items.some((item) => !item.disabledReason)) {
      session.revealedEligible = true
      session.onReadyWithEligibleTargets?.()
    }
    return
  }
  session.snapshot = Object.freeze({
    status: 'error',
    items: Object.freeze([]),
    partial: false,
    display: null,
    errorReason: receipt.status === 'notExecuted' ? receipt.reason : 'unavailable',
    refreshing: false
  })
  emitSession(session)
}

/** Start or reuse a single open-instance listNoteTargets query; ignores stale results after dispose. */
export function acquireNoteTargetDiscoverySession(
  sessionId: string,
  args: {
    readonly owner: DiffCommentOwner
    readonly ownerKey: string
    readonly display: NoteOwnerDisplay
    readonly onReadyWithEligibleTargets?: () => void
  }
): void {
  const existing = sessions.get(sessionId)
  if (
    existing &&
    !existing.disposed &&
    existing.ownerKey === args.ownerKey &&
    sameNoteDisplay(existing.display, args.display)
  ) {
    existing.owner = args.owner
    if (args.onReadyWithEligibleTargets) {
      existing.onReadyWithEligibleTargets = args.onReadyWithEligibleTargets
    }
    return
  }
  if (existing) {
    existing.disposed = true
  }
  const session: TargetDiscoverySession = {
    sessionId,
    owner: args.owner,
    ownerKey: args.ownerKey,
    display: args.display,
    disposed: false,
    fetchSeq: 0,
    revealedEligible: false,
    onReadyWithEligibleTargets: args.onReadyWithEligibleTargets,
    snapshot: EMPTY_TARGETS_SNAPSHOT,
    listeners: existing ? existing.listeners : new Set()
  }
  const waiting = pendingListeners.get(sessionId)
  if (waiting) {
    for (const listener of waiting) {
      session.listeners.add(listener)
    }
    pendingListeners.delete(sessionId)
  }
  sessions.set(sessionId, session)
  emitSession(session)
  void runSessionFetch(session)
}

export function refreshNoteTargetDiscoverySession(
  sessionId: string,
  owner?: DiffCommentOwner
): void {
  const session = sessions.get(sessionId)
  if (!session || session.disposed) {
    return
  }
  const activeOwner = owner ?? session.owner
  const routing = resolveNoteSourceRoutingMode(activeOwner)
  if (routing.mode !== 'desktop-multi-window') {
    session.fetchSeq += 1
    session.snapshot = Object.freeze({
      status: 'error',
      items: Object.freeze([]),
      partial: false,
      display: null,
      errorReason:
        routing.mode === 'desktop-unavailable' && routing.reason === 'paired_route_unavailable'
          ? 'paired_route_unavailable'
          : 'unsupported',
      refreshing: false
    })
    emitSession(session)
    return
  }
  session.owner = activeOwner
  session.ownerKey = routing.ownerKey
  session.display = routing.display
  // Clear prior candidates while refreshing so neither menu nor sidebar can borrow stale targets.
  session.snapshot = Object.freeze({
    status: 'loading',
    items: Object.freeze([]),
    partial: false,
    display: null,
    refreshing: true
  })
  emitSession(session)
  void runSessionFetch(session)
}

export function disposeNoteTargetDiscoverySession(sessionId: string): void {
  pendingListeners.delete(sessionId)
  const session = sessions.get(sessionId)
  if (!session) {
    return
  }
  session.disposed = true
  sessions.delete(sessionId)
  session.listeners.clear()
}

export function getNoteTargetDiscoverySnapshot(sessionId: string): DesktopNoteTargetsSnapshot {
  return sessions.get(sessionId)?.snapshot ?? EMPTY_TARGETS_SNAPSHOT
}

export function subscribeNoteTargetDiscoverySession(
  sessionId: string,
  listener: () => void
): () => void {
  const session = sessions.get(sessionId)
  if (session) {
    session.listeners.add(listener)
    return () => {
      session.listeners.delete(listener)
    }
  }
  let waiting = pendingListeners.get(sessionId)
  if (!waiting) {
    waiting = new Set()
    pendingListeners.set(sessionId, waiting)
  }
  waiting.add(listener)
  return () => {
    sessions.get(sessionId)?.listeners.delete(listener)
    const set = pendingListeners.get(sessionId)
    if (set) {
      set.delete(listener)
      if (set.size === 0) {
        pendingListeners.delete(sessionId)
      }
    }
  }
}

export function useNoteTargetDiscoverySession(
  sessionId: string | null
): DesktopNoteTargetsSnapshot {
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      sessionId ? subscribeNoteTargetDiscoverySession(sessionId, onStoreChange) : noopUnsubscribe,
    [sessionId]
  )
  const getSnapshot = useCallback(
    () => (sessionId ? getNoteTargetDiscoverySnapshot(sessionId) : EMPTY_TARGETS_SNAPSHOT),
    [sessionId]
  )
  return useSyncExternalStore(subscribe, getSnapshot, getEmptyTargetsSnapshot)
}

export function findDesktopNoteTargetBySelectionKey(
  sessionId: string,
  selectionKey: string
): DesktopNoteTargetItem | null {
  const snapshot = getNoteTargetDiscoverySnapshot(sessionId)
  if (snapshot.status !== 'ready' || snapshot.refreshing || !snapshot.display) {
    return null
  }
  const items = snapshot.items
  const exact = items.find((item) => item.targetKey === selectionKey)
  if (exact) {
    return sameNoteDisplay(exact.discoveredDisplay, snapshot.display) ? exact : null
  }
  const byRow = items.filter((item) => item.rowPaneKey === selectionKey)
  return byRow.length === 1 && sameNoteDisplay(byRow[0].discoveredDisplay, snapshot.display)
    ? byRow[0]
    : null
}

export function resetNoteTargetDiscoverySessionsForTests(): void {
  for (const session of sessions.values()) {
    session.disposed = true
    session.listeners.clear()
  }
  sessions.clear()
  pendingListeners.clear()
}
