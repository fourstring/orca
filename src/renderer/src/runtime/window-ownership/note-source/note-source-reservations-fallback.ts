import { getWindowOwnershipSnapshot } from '@/lib/workspace/ownership/window-ownership-client'
import { diffCommentSendKey } from '@/components/notes/delivery/notes-send-in-flight'
import {
  diffCommentOwnerKey,
  type DiffCommentOwner
} from '@/store/slices/diff-comments/diff-comment-owner'
import type {
  NoteReservationItem,
  NoteReservationMutationResult,
  NoteSnapshot
} from '../../../../../shared/window-ownership/window-note-reservation'
import {
  hasCurrentWindowShareForDisplay,
  resolveNoteSourceRoutingMode,
  type NoteOwnerDisplay
} from './note-source-display'
import type {
  NoteDeliveryStatus,
  OwnerReservationBucket,
  ReleaseUnconfirmedOutcome,
  UnconfirmedNoteRelease
} from './note-source-reservations-sync'

const MAX_NOTES_PER_QUERY = 128
const MAX_RELEASES_PER_MUTATION = 128

export const isCleanReservationId = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0')

export function chunkReservationItems<T>(items: readonly T[], size: number): T[][] {
  if (items.length === 0) {
    return [[]]
  }
  const chunks: T[][] = []
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size))
  }
  return chunks
}

type UncertainOwnerRecord = {
  readonly owner: DiffCommentOwner
  readonly notesBySendKey: Map<string, NoteSnapshot>
  readonly statusBySendKey: Map<string, NoteDeliveryStatus>
}

const uncertainByOwner = new Map<string, UncertainOwnerRecord>()

function releaseEqual(
  left: UnconfirmedNoteRelease | undefined,
  right: UnconfirmedNoteRelease | undefined
): boolean {
  return (
    left?.noteId === right?.noteId &&
    left?.releaseId === right?.releaseId &&
    left?.stage === right?.stage
  )
}

function statusEqual(
  left: NoteDeliveryStatus | undefined,
  right: NoteDeliveryStatus | undefined
): boolean {
  return (
    left?.state === right?.state &&
    left?.stage === right?.stage &&
    releaseEqual(left?.release, right?.release)
  )
}

/** Avoid bumping snapshotVersion and re-rendering subscribers when authoritative query results are unchanged. */
export function bucketDeliveryStateEquals(
  bucket: OwnerReservationBucket,
  nextStatus: ReadonlyMap<string, NoteDeliveryStatus>,
  nextPriorAll: readonly UnconfirmedNoteRelease[]
): boolean {
  if (
    bucket.statusBySendKey.size !== nextStatus.size ||
    bucket.priorUnconfirmedAll.length !== nextPriorAll.length
  ) {
    return false
  }
  for (const [key, value] of nextStatus) {
    if (!statusEqual(bucket.statusBySendKey.get(key), value)) {
      return false
    }
  }
  for (let index = 0; index < nextPriorAll.length; index += 1) {
    if (!releaseEqual(bucket.priorUnconfirmedAll[index], nextPriorAll[index])) {
      return false
    }
  }
  return true
}

/**
 * Release ONLY the exact unconfirmed reservation entries the user inspected.
 * Never re-queries to substitute a newer releaseId, never falls back to legacy notes payloads,
 * never delivers, never clears notes, and never claims delivery.
 */
export async function executeReleaseUnconfirmedNoteEntries(
  owner: DiffCommentOwner,
  entries: readonly UnconfirmedNoteRelease[],
  refresh: (targetOwner: DiffCommentOwner) => Promise<boolean>
): Promise<ReleaseUnconfirmedOutcome> {
  const api = typeof window !== 'undefined' ? window.api?.ownership?.noteReservations : undefined
  if (!api?.releaseUnconfirmed) {
    return { ok: false, reason: 'unavailable' }
  }
  const routing = resolveNoteSourceRoutingMode(owner)
  if (
    routing.mode !== 'desktop-multi-window' ||
    !hasCurrentWindowShareForDisplay(routing.display, getWindowOwnershipSnapshot())
  ) {
    return { ok: false, reason: 'no_share' }
  }
  const deduped: { readonly noteId: string; readonly releaseId: string }[] = []
  const seenReleaseIds = new Set<string>()
  for (const entry of entries) {
    if (!isCleanReservationId(entry.noteId, 512) || !isCleanReservationId(entry.releaseId, 128)) {
      return { ok: false, reason: 'missing_release_id' }
    }
    if (seenReleaseIds.has(entry.releaseId)) {
      continue
    }
    seenReleaseIds.add(entry.releaseId)
    deduped.push({ noteId: entry.noteId, releaseId: entry.releaseId })
  }
  if (deduped.length === 0) {
    return { ok: false, reason: 'missing_release_id' }
  }
  let latestRevision = -1
  for (const chunk of chunkReservationItems(deduped, MAX_RELEASES_PER_MUTATION)) {
    let result: NoteReservationMutationResult
    try {
      result = await api.releaseUnconfirmed({
        v: 1,
        display: routing.display,
        ownerKey: routing.ownerKey,
        releases: chunk
      })
    } catch {
      void refresh(owner)
      return { ok: false, reason: 'unavailable' }
    }
    if (!result.ok) {
      void refresh(owner)
      return { ok: false, reason: result.reason }
    }
    latestRevision = Math.max(latestRevision, result.revision)
  }
  await refresh(owner)
  return { ok: true, revision: latestRevision }
}

export function markUncertainInvokeFallback(
  owner: DiffCommentOwner,
  notes: readonly NoteSnapshot[]
): void {
  const ownerKey = diffCommentOwnerKey(owner)
  let record = uncertainByOwner.get(ownerKey)
  if (!record) {
    record = { owner, notesBySendKey: new Map(), statusBySendKey: new Map() }
    uncertainByOwner.set(ownerKey, record)
  }
  for (const note of notes) {
    const sendKey = diffCommentSendKey(owner, note)
    record.notesBySendKey.set(sendKey, note)
    record.statusBySendKey.set(sendKey, { state: 'unconfirmed', stage: 'dispatched' })
  }
}

export function readUncertainInvokeFallback(
  ownerKey: string,
  sendKey: string
): NoteDeliveryStatus | null {
  return uncertainByOwner.get(ownerKey)?.statusBySendKey.get(sendKey) ?? null
}

export function clearUncertainInvokeFallbackForOwner(ownerKey: string): boolean {
  return uncertainByOwner.delete(ownerKey)
}

export function hasUncertainInvokeFallbackForOwner(ownerKey: string): boolean {
  return uncertainByOwner.has(ownerKey)
}

export function resetUncertainInvokeFallbackForTests(): void {
  uncertainByOwner.clear()
}

/**
 * When no mounted UI bucket exists for an owner after an invoke error, reconcile directly against
 * Main's authoritative reservation table. Keeps uncertain locks if query fails; replaces with
 * exact Main state (including releaseId or unlocked) once authoritative query succeeds.
 */
export async function reconcileUncertainOwnerHeadless(
  owner: DiffCommentOwner,
  display: NoteOwnerDisplay
): Promise<boolean> {
  const ownerKey = diffCommentOwnerKey(owner)
  const record = uncertainByOwner.get(ownerKey)
  if (!record || record.notesBySendKey.size === 0) {
    return true
  }
  const api = typeof window !== 'undefined' ? window.api?.ownership?.noteReservations : undefined
  if (!api?.query) {
    return false
  }
  const entries = [...record.notesBySendKey.entries()]
  const snapshots = entries.map(([, snapshot]) => snapshot)
  const sendKeyById = new Map(entries.map(([sendKey, snapshot]) => [snapshot.id, sendKey] as const))
  const collected: NoteReservationItem[] = []
  for (const chunk of chunkReservationItems(snapshots, MAX_NOTES_PER_QUERY)) {
    let result
    try {
      result = await api.query({ v: 1, display, ownerKey, notes: chunk })
    } catch {
      return false
    }
    if (!result.ok) {
      return false
    }
    collected.push(...result.items)
  }
  const nextStatus = new Map<string, NoteDeliveryStatus>()
  const nextNotes = new Map<string, NoteSnapshot>()
  for (const item of collected) {
    if (item.matchesCallerNote !== true) {
      continue
    }
    const sendKey = sendKeyById.get(item.noteId)
    const snapshot = sendKey ? record.notesBySendKey.get(sendKey) : undefined
    if (!sendKey || !snapshot) {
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
    nextNotes.set(sendKey, snapshot)
    nextStatus.set(sendKey, {
      state: item.state,
      ...(item.stage ? { stage: item.stage } : {}),
      ...(release ? { release } : {})
    })
  }
  if (nextStatus.size === 0) {
    uncertainByOwner.delete(ownerKey)
  } else {
    uncertainByOwner.set(ownerKey, {
      owner,
      notesBySendKey: nextNotes,
      statusBySendKey: nextStatus
    })
  }
  return true
}
