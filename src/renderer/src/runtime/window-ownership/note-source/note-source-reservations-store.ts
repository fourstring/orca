import {
  diffCommentSendKey,
  isNoteInFlight
} from '@/components/notes/delivery/notes-send-in-flight'
import {
  getWindowOwnershipSnapshot,
  subscribeWindowOwnershipSnapshot
} from '@/lib/workspace/ownership/window-ownership-client'
import {
  diffCommentOwnerKey,
  type DiffCommentOwner
} from '@/store/slices/diff-comments/diff-comment-owner'
import type { DiffCommentDeliverySnapshot } from '../../../../../shared/file-review/diff-comment-mutation'
import type {
  NoteReservationStage,
  NoteReservationsChangedNotice,
  NoteSnapshot
} from '../../../../../shared/window-ownership/window-note-reservation'
import type { WindowReceipt } from '../../../../../shared/window-ownership/window-request'
import {
  hasCurrentWindowShareForDisplay,
  resolveNoteSourceRoutingMode,
  sameNoteDisplayWorkspace
} from './note-source-display'
import {
  EMPTY_UNCONFIRMED_RELEASES,
  notifyBucket,
  syncBucketReservations,
  type NoteDeliveryStatus,
  type OwnerReservationBucket,
  type ReleaseUnconfirmedOutcome,
  type UnconfirmedNoteRelease
} from './note-source-reservations-sync'
import {
  executeReleaseUnconfirmedNoteEntries,
  hasUncertainInvokeFallbackForOwner,
  markUncertainInvokeFallback,
  readUncertainInvokeFallback,
  reconcileUncertainOwnerHeadless,
  resetUncertainInvokeFallbackForTests
} from './note-source-reservations-fallback'

export {
  EMPTY_UNCONFIRMED_RELEASES,
  type NoteDeliveryStatus,
  type ReleaseUnconfirmedOutcome,
  type UnconfirmedNoteRelease
} from './note-source-reservations-sync'

const activeBuckets = new Map<string, OwnerReservationBucket>()
let detachGlobalListeners: (() => void) | null = null
let totalSubscribers = 0

const isBucketActive = (bucket: OwnerReservationBucket): boolean =>
  activeBuckets.get(bucket.ownerKey) === bucket

function ensureGlobalListeners(): void {
  if (detachGlobalListeners || typeof window === 'undefined') {
    return
  }
  const unsubs: (() => void)[] = []
  const api = window.api?.ownership?.noteReservations
  if (api?.onChanged) {
    unsubs.push(
      api.onChanged((notice: NoteReservationsChangedNotice) => {
        for (const bucket of activeBuckets.values()) {
          const routing = resolveNoteSourceRoutingMode(bucket.owner)
          if (
            routing.mode === 'desktop-multi-window' &&
            sameNoteDisplayWorkspace(routing.display, notice.display) &&
            notice.revision > bucket.lastRevision
          ) {
            void syncBucketReservations(bucket, isBucketActive, { force: true })
          }
        }
      })
    )
  }
  unsubs.push(
    subscribeWindowOwnershipSnapshot(() => {
      for (const bucket of activeBuckets.values()) {
        void syncBucketReservations(bucket, isBucketActive, { force: false })
      }
    })
  )
  detachGlobalListeners = () => {
    for (const unsub of unsubs) {
      unsub()
    }
    detachGlobalListeners = null
  }
}

function maybeDetachGlobalListeners(): void {
  if (totalSubscribers <= 0 && detachGlobalListeners) {
    totalSubscribers = 0
    detachGlobalListeners()
  }
}

export function subscribeOwnerReservationBucket(args: {
  readonly owner: DiffCommentOwner
  readonly ownerKey: string
  readonly token: symbol
  readonly getNotes: () => readonly DiffCommentDeliverySnapshot[]
  readonly onChange: () => void
}): () => void {
  let bucket = activeBuckets.get(args.ownerKey)
  if (!bucket) {
    bucket = {
      owner: args.owner,
      ownerKey: args.ownerKey,
      subscribers: new Map(),
      statusBySendKey: new Map(),
      priorUnconfirmedByNoteId: new Map(),
      priorUnconfirmedAll: EMPTY_UNCONFIRMED_RELEASES,
      lastRevision: -1,
      lastQuerySignature: null,
      requestSeq: 0,
      snapshotVersion: 0
    }
    activeBuckets.set(args.ownerKey, bucket)
  }
  bucket.owner = args.owner
  bucket.subscribers.set(args.token, { getNotes: args.getNotes, onChange: args.onChange })
  totalSubscribers += 1
  ensureGlobalListeners()
  void syncBucketReservations(bucket, isBucketActive, { force: false })
  return () => {
    const current = activeBuckets.get(args.ownerKey)
    if (current && current.subscribers.delete(args.token)) {
      totalSubscribers -= 1
      if (current.subscribers.size === 0) {
        activeBuckets.delete(args.ownerKey)
      }
      maybeDetachGlobalListeners()
    }
  }
}

export function readOwnerBucketSnapshot(ownerKey: string | null): {
  readonly version: number
  readonly priorById: ReadonlyMap<string, readonly UnconfirmedNoteRelease[]> | undefined
  readonly priorAll: readonly UnconfirmedNoteRelease[]
} {
  const bucket = ownerKey ? activeBuckets.get(ownerKey) : undefined
  return {
    version: bucket?.snapshotVersion ?? 0,
    priorById: bucket?.priorUnconfirmedByNoteId,
    priorAll: bucket?.priorUnconfirmedAll ?? EMPTY_UNCONFIRMED_RELEASES
  }
}

/** Imperative delivery status lookup for pre-send verification and keyboard shortcuts. */
export function getNoteDeliveryStatus(
  owner: DiffCommentOwner,
  note: DiffCommentDeliverySnapshot
): NoteDeliveryStatus | null {
  const ownerKey = diffCommentOwnerKey(owner)
  const sendKey = diffCommentSendKey(owner, note)
  const bucket = activeBuckets.get(ownerKey)
  const desktop = bucket?.statusBySendKey.get(sendKey) ?? null
  if (desktop?.state === 'unconfirmed' || desktop?.state === 'pending_cleanup') {
    return desktop
  }
  const uncertainFallback = readUncertainInvokeFallback(ownerKey, sendKey)
  if (uncertainFallback) {
    return uncertainFallback
  }
  if (isNoteInFlight(sendKey)) {
    return desktop ?? { state: 'in_flight' }
  }
  return desktop
}

export async function refreshOwnerReservations(
  owner: DiffCommentOwner,
  options: { readonly force?: boolean } = {}
): Promise<boolean> {
  const ownerKey = diffCommentOwnerKey(owner)
  const bucket = activeBuckets.get(ownerKey)
  if (!bucket) {
    if (!hasUncertainInvokeFallbackForOwner(ownerKey)) {
      return false
    }
    const routing = resolveNoteSourceRoutingMode(owner)
    if (
      routing.mode !== 'desktop-multi-window' ||
      !hasCurrentWindowShareForDisplay(routing.display, getWindowOwnershipSnapshot())
    ) {
      return false
    }
    return reconcileUncertainOwnerHeadless(owner, routing.display)
  }
  bucket.owner = owner
  return syncBucketReservations(bucket, isBucketActive, { force: options.force ?? true })
}

/** Keep an anti-duplicate uncertain lock after a post-dispatch IPC error until authoritative query succeeds. */
export function noteReservationDispatchUnknownOnInvokeError(
  owner: DiffCommentOwner,
  notes: readonly NoteSnapshot[]
): void {
  markUncertainInvokeFallback(owner, notes)
  const bucket = activeBuckets.get(diffCommentOwnerKey(owner))
  if (!bucket) {
    return
  }
  bucket.requestSeq += 1
  notifyBucket(bucket)
}

/** Reflect a settled deliverNotes receipt immediately, then fetch authoritative state (including releaseIds). */
export function noteReservationSettledFromDeliverReceipt(
  owner: DiffCommentOwner,
  notes: readonly NoteSnapshot[],
  receipt: WindowReceipt | null
): void {
  const bucket = activeBuckets.get(diffCommentOwnerKey(owner))
  if (!bucket) {
    return
  }
  bucket.requestSeq += 1
  const next = new Map(bucket.statusBySendKey)
  if (
    receipt?.status === 'completed' &&
    (receipt.stage === 'recorded' || receipt.stage === 'submitted')
  ) {
    for (const note of notes) {
      next.set(diffCommentSendKey(owner, note), {
        state: 'pending_cleanup',
        stage: receipt.stage
      })
    }
    bucket.statusBySendKey = next
    notifyBucket(bucket)
  } else if (receipt?.status === 'unknown') {
    const stage: NoteReservationStage = receipt.stage === 'expired' ? 'dispatched' : receipt.stage
    for (const note of notes) {
      next.set(diffCommentSendKey(owner, note), {
        state: 'unconfirmed',
        stage
      })
    }
    bucket.statusBySendKey = next
    notifyBucket(bucket)
  }
  void syncBucketReservations(bucket, isBucketActive, { force: true })
}

export async function releaseUnconfirmedNoteEntries(
  owner: DiffCommentOwner,
  entries: readonly UnconfirmedNoteRelease[]
): Promise<ReleaseUnconfirmedOutcome> {
  return executeReleaseUnconfirmedNoteEntries(owner, entries, (targetOwner) =>
    refreshOwnerReservations(targetOwner, { force: true })
  )
}

export function resetNoteReservationClientForTests(): void {
  activeBuckets.clear()
  resetUncertainInvokeFallbackForTests()
  totalSubscribers = 0
  detachGlobalListeners?.()
}
