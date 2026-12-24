import { createHash } from 'node:crypto'
import {
  matchesDeliveredDiffComment,
  type DiffCommentDeliverySnapshot
} from '../../../shared/file-review/diff-comment-mutation'
import { measureUtf8ByteLength } from '../../../shared/text/utf8-byte-limits'
import {
  hasUniqueNoteSnapshotIds,
  hasUniqueNoteReleaseIds,
  resolveVerifiedNoteOwnerKey,
  type NoteReservationConflict,
  type NoteReservationDisplay,
  type NoteReservationItem,
  type NoteReservationQueryResult,
  type NoteReservationRefusalReason,
  type NoteReservationReleaseEntry,
  type NoteReservationStage,
  type NoteReservationState
} from '../../../shared/window-ownership/window-note-reservation'
import type { WindowRefusal } from '../../../shared/window-ownership/window-request'

const MAX_QUERY_ITEMS = 1024
const QUERY_ITEM_BUDGET_BYTES = 256 * 1024 - 512
type NoteConflictKind = Exclude<NoteReservationConflict, 'capacity'>

const CONFLICT_PRIORITY: Record<NoteConflictKind, number> = {
  already_cleaned: 1,
  in_flight: 2,
  pending_cleanup: 3,
  unconfirmed: 4
}

export type QueryableNoteEntry = {
  readonly snapshot: DiffCommentDeliverySnapshot
  readonly state: NoteReservationState
  readonly stage: NoteReservationStage
  readonly releaseId?: string
}

export type BatchNoteArgs = {
  readonly ownerKey: string
  readonly display: NoteReservationDisplay
  readonly notes: readonly DiffCommentDeliverySnapshot[]
}

export type ReleaseUnconfirmedNotesArgs = {
  readonly ownerKey: string
  readonly display: NoteReservationDisplay
  readonly releases: readonly NoteReservationReleaseEntry[]
}

export type MatchNotesOutcome<T extends QueryableNoteEntry> =
  | { readonly ok: true; readonly matched: readonly T[] }
  | { readonly ok: false; readonly reason: NoteReservationRefusalReason }

export type BatchInspection =
  | { readonly ok: true; readonly canonicalOwnerKey: string; readonly digests: readonly string[] }
  | { readonly ok: false; readonly refusal: WindowRefusal }

const isOpaqueId = (value: string, max: number): boolean =>
  value.length > 0 && value.length <= max && !value.includes('\0')

export function cloneNoteSnapshot(note: DiffCommentDeliverySnapshot): DiffCommentDeliverySnapshot {
  return {
    id: note.id,
    filePath: note.filePath,
    body: note.body,
    lineNumber: note.lineNumber,
    ...(note.startLine !== undefined ? { startLine: note.startLine } : {}),
    ...(note.selectedText !== undefined ? { selectedText: note.selectedText } : {}),
    ...(note.source !== undefined ? { source: note.source } : {}),
    ...(note.updatedAt !== undefined ? { updatedAt: note.updatedAt } : {})
  }
}

export function computeNoteSnapshotDigest(
  ownerKey: string,
  note: DiffCommentDeliverySnapshot
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        ownerKey,
        note.id,
        note.body,
        note.filePath,
        note.lineNumber,
        note.startLine === undefined ? null : ['start', note.startLine],
        note.selectedText === undefined ? null : ['sel', note.selectedText],
        note.source === undefined ? null : ['src', note.source],
        note.updatedAt === undefined ? null : ['upd', note.updatedAt]
      ])
    )
    .digest('hex')
}

export function inspectNoteBatch(args: {
  readonly batch: BatchNoteArgs
  readonly byOwner: ReadonlyMap<string, ReadonlyMap<string, readonly QueryableNoteEntry[]>>
  readonly cleanedDigests: ReadonlySet<string>
  readonly activeNoteCount: number
  readonly batchCount: number
  readonly maxReservedNotes: number
  readonly maxBatches: number
}): BatchInspection {
  const { batch, byOwner, cleanedDigests } = args
  const canonicalOwnerKey = resolveVerifiedNoteOwnerKey(batch.ownerKey, batch.display)
  if (
    !canonicalOwnerKey ||
    batch.notes.length === 0 ||
    batch.notes.length > 128 ||
    !hasUniqueNoteSnapshotIds(batch.notes)
  ) {
    return { ok: false, refusal: { status: 'notExecuted', reason: 'invalid_request' } }
  }
  const ownerBuckets = byOwner.get(canonicalOwnerKey)
  let conflictState: NoteConflictKind | null = null
  const digests: string[] = []
  for (const note of batch.notes) {
    const digest = computeNoteSnapshotDigest(canonicalOwnerKey, note)
    digests.push(digest)
    const existing = ownerBuckets
      ?.get(note.id)
      ?.find((entry) => matchesDeliveredDiffComment(entry.snapshot, note))
    const matchedState: NoteConflictKind | null = existing
      ? existing.state
      : cleanedDigests.has(digest)
        ? 'already_cleaned'
        : null
    if (
      matchedState &&
      (!conflictState || CONFLICT_PRIORITY[matchedState] > CONFLICT_PRIORITY[conflictState])
    ) {
      conflictState = matchedState
    }
  }
  if (conflictState) {
    return {
      ok: false,
      refusal: { status: 'notExecuted', reason: 'busy', noteConflict: conflictState }
    }
  }
  if (
    args.activeNoteCount + batch.notes.length > args.maxReservedNotes ||
    args.batchCount + 1 > args.maxBatches
  ) {
    return {
      ok: false,
      refusal: { status: 'notExecuted', reason: 'busy', noteConflict: 'capacity' }
    }
  }
  return { ok: true, canonicalOwnerKey, digests }
}

export function resolveUnconfirmedReleaseMatches<T extends QueryableNoteEntry>(
  args: ReleaseUnconfirmedNotesArgs,
  byOwner: ReadonlyMap<string, ReadonlyMap<string, readonly T[]>>
): MatchNotesOutcome<T> {
  const canonicalOwnerKey = resolveVerifiedNoteOwnerKey(args.ownerKey, args.display)
  if (!canonicalOwnerKey) {
    return { ok: false, reason: 'owner_mismatch' }
  }
  const { releases } = args
  const validIds = releases.every(
    (item) => isOpaqueId(item.noteId, 512) && isOpaqueId(item.releaseId, 128)
  )
  if (
    releases.length === 0 ||
    releases.length > 128 ||
    !validIds ||
    !hasUniqueNoteReleaseIds(releases)
  ) {
    return { ok: false, reason: 'invalid_request' }
  }
  const buckets = byOwner.get(canonicalOwnerKey)
  if (!buckets) {
    return { ok: false, reason: 'not_found' }
  }
  const matched: T[] = []
  for (const item of releases) {
    const bucket = buckets.get(item.noteId)
    if (!bucket || bucket.length === 0) {
      return { ok: false, reason: 'not_found' }
    }
    const exact = bucket.find((entry) => entry.releaseId === item.releaseId)
    if (!exact) {
      const hasUnconfirmed = bucket.some((entry) => entry.state === 'unconfirmed')
      return { ok: false, reason: hasUnconfirmed ? 'version_mismatch' : 'wrong_state' }
    }
    if (exact.state !== 'unconfirmed') {
      return { ok: false, reason: 'wrong_state' }
    }
    matched.push(exact)
  }
  return { ok: true, matched }
}

export function resolvePendingCleanupMatches<T extends QueryableNoteEntry>(
  args: BatchNoteArgs,
  byOwner: ReadonlyMap<string, ReadonlyMap<string, readonly T[]>>
): MatchNotesOutcome<T> {
  const canonicalOwnerKey = resolveVerifiedNoteOwnerKey(args.ownerKey, args.display)
  if (!canonicalOwnerKey) {
    return { ok: false, reason: 'owner_mismatch' }
  }
  const { notes } = args
  if (notes.length === 0 || notes.length > 128 || !hasUniqueNoteSnapshotIds(notes)) {
    return { ok: false, reason: 'invalid_request' }
  }
  const buckets = byOwner.get(canonicalOwnerKey)
  if (!buckets) {
    return { ok: false, reason: 'not_found' }
  }
  const matched: T[] = []
  for (const note of notes) {
    const bucket = buckets.get(note.id)
    if (!bucket || bucket.length === 0) {
      return { ok: false, reason: 'not_found' }
    }
    const exact = bucket.find((entry) => matchesDeliveredDiffComment(entry.snapshot, note))
    if (!exact) {
      return { ok: false, reason: 'version_mismatch' }
    }
    if (exact.state !== 'pending_cleanup') {
      return { ok: false, reason: 'wrong_state' }
    }
    matched.push(exact)
  }
  return { ok: true, matched }
}

export function buildNoteReservationQueryResult(args: {
  readonly revision: number
  readonly buckets: ReadonlyMap<string, readonly QueryableNoteEntry[]> | undefined
  readonly callerNotes?: readonly DiffCommentDeliverySnapshot[]
  readonly includePendingCleanupSnapshots?: boolean
}): Extract<NoteReservationQueryResult, { ok: true }> {
  const { revision, buckets, callerNotes, includePendingCleanupSnapshots } = args
  const callerById = callerNotes
    ? new Map(callerNotes.map((note) => [note.id, note] as const))
    : null
  const primary: QueryableNoteEntry[] = []
  const deferred: QueryableNoteEntry[] = []
  if (buckets) {
    for (const entries of buckets.values()) {
      for (const entry of entries) {
        if (includePendingCleanupSnapshots && entry.state !== 'pending_cleanup') {
          deferred.push(entry)
        } else {
          primary.push(entry)
        }
      }
    }
  }
  const ordered = deferred.length > 0 ? [...primary, ...deferred] : primary
  const items: NoteReservationItem[] = []
  let bytes = 0
  let truncated = false
  for (const entry of ordered) {
    const callerNote = callerById?.get(entry.snapshot.id)
    const item: NoteReservationItem = {
      noteId: entry.snapshot.id,
      state: entry.state,
      stage: entry.stage,
      ...(entry.snapshot.updatedAt !== undefined ? { updatedAt: entry.snapshot.updatedAt } : {}),
      ...(callerById
        ? {
            matchesCallerNote: Boolean(
              callerNote && matchesDeliveredDiffComment(entry.snapshot, callerNote)
            )
          }
        : {}),
      ...(entry.state === 'unconfirmed' && entry.releaseId !== undefined
        ? { releaseId: entry.releaseId }
        : {}),
      ...(includePendingCleanupSnapshots && entry.state === 'pending_cleanup'
        ? { cleanupSnapshot: cloneNoteSnapshot(entry.snapshot) }
        : {})
    }
    const itemBytes = measureUtf8ByteLength(JSON.stringify(item)).byteLength + 1
    if (items.length >= MAX_QUERY_ITEMS || bytes + itemBytes > QUERY_ITEM_BUDGET_BYTES) {
      truncated = true
      break
    }
    bytes += itemBytes
    items.push(item)
  }
  return {
    ok: true,
    revision,
    items,
    ...(truncated ? { truncated: true as const } : {})
  }
}
