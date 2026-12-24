import { diffCommentSendKey } from '@/components/notes/delivery/notes-send-in-flight'
import { getWindowOwnershipSnapshot } from '@/lib/workspace/ownership/window-ownership-client'
import type { DiffCommentOwner } from '@/store/slices/diff-comments/diff-comment-owner'
import type { DiffCommentDeliverySnapshot } from '../../../../../shared/file-review/diff-comment-mutation'
import {
  noteSnapshotZ,
  type NoteReservationItem,
  type NoteReservationRefusalReason,
  type NoteReservationStage,
  type NoteReservationState,
  type NoteSnapshot
} from '../../../../../shared/window-ownership/window-note-reservation'
import { toStrictNoteSnapshot } from './note-source-batch'
import {
  hasCurrentWindowShareForDisplay,
  resolveNoteSourceRoutingMode,
  type NoteOwnerDisplay
} from './note-source-display'
import {
  bucketDeliveryStateEquals,
  chunkReservationItems,
  clearUncertainInvokeFallbackForOwner,
  isCleanReservationId
} from './note-source-reservations-fallback'

const MAX_NOTES_PER_QUERY = 128
const snapshotValidator = noteSnapshotZ()

/** Exact unconfirmed reservation handle kept strictly in memory (never written to DOM or logs). */
export type UnconfirmedNoteRelease = {
  readonly noteId: string
  readonly releaseId: string
  readonly stage?: NoteReservationStage
}

export type NoteDeliveryStatus = {
  readonly state: NoteReservationState
  readonly stage?: NoteReservationStage
  readonly release?: UnconfirmedNoteRelease
}

export type ReleaseUnconfirmedOutcome =
  | { readonly ok: true; readonly revision: number }
  | {
      readonly ok: false
      readonly reason: NoteReservationRefusalReason | 'unavailable' | 'missing_release_id'
    }

export type SubscriberRecord = {
  readonly getNotes: () => readonly DiffCommentDeliverySnapshot[]
  readonly onChange: () => void
}

export type OwnerReservationBucket = {
  owner: DiffCommentOwner
  readonly ownerKey: string
  readonly subscribers: Map<symbol, SubscriberRecord>
  statusBySendKey: Map<string, NoteDeliveryStatus>
  priorUnconfirmedByNoteId: Map<string, readonly UnconfirmedNoteRelease[]>
  priorUnconfirmedAll: readonly UnconfirmedNoteRelease[]
  lastRevision: number
  lastQuerySignature: string | null
  requestSeq: number
  snapshotVersion: number
}

export const EMPTY_UNCONFIRMED_RELEASES: readonly UnconfirmedNoteRelease[] = Object.freeze([])

export function notifyBucket(bucket: OwnerReservationBucket): void {
  bucket.snapshotVersion += 1
  for (const subscriber of bucket.subscribers.values()) {
    subscriber.onChange()
  }
}

export function clearBucketState(bucket: OwnerReservationBucket): void {
  const hadData =
    bucket.statusBySendKey.size > 0 ||
    bucket.priorUnconfirmedByNoteId.size > 0 ||
    bucket.priorUnconfirmedAll.length > 0
  bucket.statusBySendKey = new Map()
  bucket.priorUnconfirmedByNoteId = new Map()
  bucket.priorUnconfirmedAll = EMPTY_UNCONFIRMED_RELEASES
  bucket.lastQuerySignature = null
  if (hadData) {
    notifyBucket(bucket)
  }
}

function collectUniqueSubscriberSnapshots(bucket: OwnerReservationBucket): {
  readonly snapshots: NoteSnapshot[]
  readonly sendKeyById: Map<string, string>
} {
  const byId = new Map<string, NoteSnapshot>()
  const sendKeyById = new Map<string, string>()
  for (const subscriber of bucket.subscribers.values()) {
    for (const note of subscriber.getNotes()) {
      if (byId.has(note.id)) {
        continue
      }
      const strict = toStrictNoteSnapshot(note)
      // Skip schema-invalid oversized notes so they cannot fail reservation queries for valid notes.
      if (!snapshotValidator.safeParse(strict).success) {
        continue
      }
      byId.set(strict.id, strict)
      sendKeyById.set(strict.id, diffCommentSendKey(bucket.owner, strict))
    }
  }
  return { snapshots: [...byId.values()], sendKeyById }
}

function querySignatureFor(display: NoteOwnerDisplay, sendKeys: Iterable<string>): string {
  return JSON.stringify([
    display.hostId,
    display.workspaceKey,
    display.server?.pairingRevision ?? null,
    display.server?.runtimeId ?? null,
    display.server?.epoch ?? null,
    [...sendKeys].sort()
  ])
}

function applyQueryItemsToBucket(
  bucket: OwnerReservationBucket,
  revision: number,
  items: readonly NoteReservationItem[],
  sendKeyById: ReadonlyMap<string, string>
): void {
  const nextStatus = new Map<string, NoteDeliveryStatus>()
  const nextPriorById = new Map<string, UnconfirmedNoteRelease[]>()
  const seenPriorReleaseIds = new Set<string>()
  const matchedReleaseKeys = new Set<string>()
  const nextPriorAll: UnconfirmedNoteRelease[] = []

  for (const item of items) {
    if (item.matchesCallerNote !== true) {
      continue
    }
    const sendKey = sendKeyById.get(item.noteId)
    if (!sendKey) {
      continue
    }
    const release =
      item.state === 'unconfirmed' && isCleanReservationId(item.releaseId, 128)
        ? Object.freeze({
            noteId: item.noteId,
            releaseId: item.releaseId,
            ...(item.stage ? { stage: item.stage } : {})
          })
        : undefined
    if (release) {
      matchedReleaseKeys.add(`${release.noteId}\0${release.releaseId}`)
    }
    nextStatus.set(sendKey, {
      state: item.state,
      ...(item.stage ? { stage: item.stage } : {}),
      ...(release ? { release } : {})
    })
  }

  for (const item of items) {
    if (item.matchesCallerNote === true || item.state !== 'unconfirmed') {
      continue
    }
    if (!isCleanReservationId(item.releaseId, 128)) {
      continue
    }
    const dedupeKey = `${item.noteId}\0${item.releaseId}`
    if (matchedReleaseKeys.has(dedupeKey) || seenPriorReleaseIds.has(item.releaseId)) {
      continue
    }
    seenPriorReleaseIds.add(item.releaseId)
    const release: UnconfirmedNoteRelease = Object.freeze({
      noteId: item.noteId,
      releaseId: item.releaseId,
      ...(item.stage ? { stage: item.stage } : {})
    })
    nextPriorAll.push(release)
    const existing = nextPriorById.get(item.noteId)
    if (existing) {
      existing.push(release)
    } else {
      nextPriorById.set(item.noteId, [release])
    }
  }

  bucket.lastRevision = revision
  const hadFallback = clearUncertainInvokeFallbackForOwner(bucket.ownerKey)
  const unchanged = !hadFallback && bucketDeliveryStateEquals(bucket, nextStatus, nextPriorAll)
  if (unchanged) {
    return
  }
  bucket.statusBySendKey = nextStatus
  bucket.priorUnconfirmedByNoteId = new Map(
    [...nextPriorById.entries()].map(([id, list]) => [id, Object.freeze(list)])
  )
  bucket.priorUnconfirmedAll = Object.freeze(nextPriorAll)
  notifyBucket(bucket)
}

export async function syncBucketReservations(
  bucket: OwnerReservationBucket,
  isBucketActive: (candidate: OwnerReservationBucket) => boolean,
  options: { readonly force: boolean }
): Promise<boolean> {
  const api = typeof window !== 'undefined' ? window.api?.ownership?.noteReservations : undefined
  if (!api?.query) {
    clearBucketState(bucket)
    return false
  }
  const routing = resolveNoteSourceRoutingMode(bucket.owner)
  if (
    routing.mode !== 'desktop-multi-window' ||
    !hasCurrentWindowShareForDisplay(routing.display, getWindowOwnershipSnapshot())
  ) {
    clearBucketState(bucket)
    return false
  }
  const { snapshots, sendKeyById } = collectUniqueSubscriberSnapshots(bucket)
  if (snapshots.length === 0) {
    clearBucketState(bucket)
    return false
  }
  const signature = querySignatureFor(routing.display, sendKeyById.values())
  if (!options.force && bucket.lastQuerySignature === signature) {
    return true
  }
  bucket.lastQuerySignature = signature
  const seq = ++bucket.requestSeq
  const collectedItems: NoteReservationItem[] = []
  let latestRevision = -1

  for (const chunk of chunkReservationItems(snapshots, MAX_NOTES_PER_QUERY)) {
    let result
    try {
      result = await api.query({
        v: 1,
        display: routing.display,
        ownerKey: bucket.ownerKey,
        notes: chunk
      })
    } catch {
      return false
    }
    if (
      !isBucketActive(bucket) ||
      bucket.requestSeq !== seq ||
      !hasCurrentWindowShareForDisplay(routing.display, getWindowOwnershipSnapshot())
    ) {
      return false
    }
    if (!result.ok) {
      if (
        result.reason === 'no_share' ||
        result.reason === 'owner_mismatch' ||
        result.reason === 'display_mismatch'
      ) {
        clearBucketState(bucket)
      }
      return false
    }
    if (result.revision < bucket.lastRevision) {
      return false
    }
    latestRevision = Math.max(latestRevision, result.revision)
    collectedItems.push(...result.items)
  }

  if (latestRevision >= bucket.lastRevision) {
    applyQueryItemsToBucket(bucket, latestRevision, collectedItems, sendKeyById)
    return true
  }
  return false
}
