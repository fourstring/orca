import {
  collectMarkdownReviewFallbackExcerpts,
  formatMarkdownReviewNoteSnapshots
} from '@/lib/editor/markdown/review-notes/markdown-review-notes'
import {
  diffCommentSendKey,
  isNoteInFlight
} from '@/components/notes/delivery/notes-send-in-flight'
import {
  diffCommentOwnerKey,
  type DiffCommentOwner
} from '@/store/slices/diff-comments/diff-comment-owner'
import {
  matchesDeliveredDiffComment,
  type DiffCommentDeliverySnapshot
} from '../../../../../shared/file-review/diff-comment-mutation'
import type { DiffComment } from '../../../../../shared/file-review/diff-comment-types'
import { formatDiffComments } from '../../../../../shared/file-review/diff-comments-format'
import {
  hasUniqueNoteSnapshotIds,
  noteSnapshotZ,
  type NoteReservationState,
  type NoteSnapshot
} from '../../../../../shared/window-ownership/window-note-reservation'
import { measureUtf8ByteLength } from '../../../../../shared/text/utf8-byte-limits'
import {
  windowRequestSchema,
  type NoteCandidate,
  type WindowRequest
} from '../../../../../shared/window-ownership/window-request'
import type { NoteOwnerDisplay } from './note-source-display'

export type NoteDeliveryFormat = 'diff' | 'markdown'

export type CaptureNoteBatchFailureReason =
  | 'empty'
  | 'too_many_notes'
  | 'note_too_large'
  | 'payload_too_large'
  | 'invalid_batch'

export type CapturedNoteBatch = {
  readonly owner: DiffCommentOwner
  readonly ownerKey: string
  readonly notes: readonly NoteSnapshot[]
  readonly format: NoteDeliveryFormat
  readonly fallbackExcerpts?: Readonly<Record<string, string>>
}

export type CaptureNoteBatchResult =
  | { readonly ok: true; readonly batch: CapturedNoteBatch }
  | { readonly ok: false; readonly reason: CaptureNoteBatchFailureReason }

export type NoteBatchVerificationResult =
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly reason:
        | 'invalid_batch'
        | 'owner_unavailable'
        | 'stale_selection'
        | 'reserved_in_flight'
        | 'reserved_unconfirmed'
        | 'reserved_pending_cleanup'
    }

const MAX_DELIVER_NOTES = 128
const MAX_NOTE_TEXT_LENGTH = 65536
const MAX_NOTE_PATH_LENGTH = 8192
// Leave safe headroom under WP6b's 256 KiB IPC frame budget for display/target/envelope metadata.
const MAX_BATCH_PAYLOAD_UTF8_BYTES = 240 * 1024
const snapshotValidator = noteSnapshotZ()

/** Strip every extra DiffComment field and freeze only the 8 versioned delivery fields (keeping lineNumber 0). */
export function toStrictNoteSnapshot(note: DiffCommentDeliverySnapshot): NoteSnapshot {
  return Object.freeze({
    id: note.id,
    filePath: note.filePath,
    body: note.body,
    lineNumber: note.lineNumber,
    ...(note.startLine !== undefined ? { startLine: note.startLine } : {}),
    ...(note.selectedText !== undefined ? { selectedText: note.selectedText } : {}),
    ...(note.source !== undefined ? { source: note.source } : {}),
    ...(note.updatedAt !== undefined ? { updatedAt: note.updatedAt } : {})
  })
}

/** Capture an immutable, strictly validated batch for the clicked scope; never mutates or drops items later. */
export function captureNoteDeliveryBatchResult(args: {
  readonly owner: DiffCommentOwner
  readonly notes: readonly DiffCommentDeliverySnapshot[]
  readonly format?: NoteDeliveryFormat
  readonly markdownContent?: string
}): CaptureNoteBatchResult {
  if (args.notes.length === 0) {
    return { ok: false, reason: 'empty' }
  }
  if (args.notes.length > MAX_DELIVER_NOTES) {
    return { ok: false, reason: 'too_many_notes' }
  }
  const snapshots = args.notes.map(toStrictNoteSnapshot)
  if (!hasUniqueNoteSnapshotIds(snapshots)) {
    return { ok: false, reason: 'invalid_batch' }
  }
  for (const snapshot of snapshots) {
    if (
      snapshot.body.length > MAX_NOTE_TEXT_LENGTH ||
      (snapshot.selectedText !== undefined &&
        snapshot.selectedText.length > MAX_NOTE_TEXT_LENGTH) ||
      snapshot.filePath.length > MAX_NOTE_PATH_LENGTH
    ) {
      return { ok: false, reason: 'note_too_large' }
    }
    if (!snapshotValidator.safeParse(snapshot).success) {
      return { ok: false, reason: 'invalid_batch' }
    }
  }
  const format: NoteDeliveryFormat = args.format === 'markdown' ? 'markdown' : 'diff'
  if (format === 'markdown' && !snapshots.every((note) => note.source === 'markdown')) {
    return { ok: false, reason: 'invalid_batch' }
  }
  const fallbackExcerpts =
    format === 'markdown' && args.markdownContent !== undefined
      ? collectMarkdownReviewFallbackExcerpts(snapshots, args.markdownContent)
      : undefined
  if (fallbackExcerpts) {
    for (const excerpt of Object.values(fallbackExcerpts)) {
      if (excerpt.length > MAX_NOTE_TEXT_LENGTH) {
        return { ok: false, reason: 'note_too_large' }
      }
    }
  }
  const ownerKey = diffCommentOwnerKey(args.owner)
  const serialized = JSON.stringify({
    ownerKey,
    notes: snapshots,
    format,
    ...(fallbackExcerpts ? { fallbackExcerpts } : {})
  })
  if (
    measureUtf8ByteLength(serialized, { stopAfterBytes: MAX_BATCH_PAYLOAD_UTF8_BYTES })
      .exceededLimit
  ) {
    return { ok: false, reason: 'payload_too_large' }
  }
  return {
    ok: true,
    batch: Object.freeze({
      owner: args.owner,
      ownerKey,
      notes: Object.freeze(snapshots),
      format,
      ...(fallbackExcerpts ? { fallbackExcerpts } : {})
    })
  }
}

export function captureNoteDeliveryBatch(args: {
  readonly owner: DiffCommentOwner
  readonly notes: readonly DiffCommentDeliverySnapshot[]
  readonly format?: NoteDeliveryFormat
  readonly markdownContent?: string
}): CapturedNoteBatch | null {
  const result = captureNoteDeliveryBatchResult(args)
  return result.ok ? result.batch : null
}

/** Reconstruct the original Diff or Markdown prompt on the target window without mutating note snapshots. */
export function formatDeliveredNotesPrompt(payload: {
  readonly notes: readonly NoteSnapshot[]
  readonly format?: NoteDeliveryFormat
  readonly fallbackExcerpts?: Readonly<Record<string, string>>
}): string {
  if (payload.notes.length === 0) {
    return ''
  }
  if (payload.format === 'markdown') {
    return formatMarkdownReviewNoteSnapshots(payload.notes, payload.fallbackExcerpts)
  }
  const asDiffComments: DiffComment[] = payload.notes.map((note) => ({
    ...note,
    worktreeId: '',
    createdAt: 0,
    side: 'modified'
  }))
  return formatDiffComments(asDiffComments)
}

/** Verify the entire captured batch right before sending; any stale, sent, or overlapping item rejects the whole batch. */
export function verifyCapturedNoteBatchBeforeSend(
  currentComments: readonly DiffComment[] | undefined,
  batch: CapturedNoteBatch,
  getReservationState: (
    owner: DiffCommentOwner,
    note: DiffCommentDeliverySnapshot
  ) => NoteReservationState | null
): NoteBatchVerificationResult {
  if (
    batch.notes.length === 0 ||
    batch.notes.length > MAX_DELIVER_NOTES ||
    !hasUniqueNoteSnapshotIds(batch.notes)
  ) {
    return { ok: false, reason: 'invalid_batch' }
  }
  if (currentComments === undefined) {
    return { ok: false, reason: 'owner_unavailable' }
  }
  const currentById = new Map(currentComments.map((comment) => [comment.id, comment] as const))
  for (const snapshot of batch.notes) {
    const live = currentById.get(snapshot.id)
    if (!live || live.sentAt || !matchesDeliveredDiffComment(live, snapshot)) {
      return { ok: false, reason: 'stale_selection' }
    }
    if (isNoteInFlight(diffCommentSendKey(batch.owner, snapshot))) {
      return { ok: false, reason: 'reserved_in_flight' }
    }
    const reserved = getReservationState(batch.owner, snapshot)
    if (reserved === 'unconfirmed') {
      return { ok: false, reason: 'reserved_unconfirmed' }
    }
    if (reserved === 'pending_cleanup') {
      return { ok: false, reason: 'reserved_pending_cleanup' }
    }
    if (reserved === 'in_flight') {
      return { ok: false, reason: 'reserved_in_flight' }
    }
  }
  return { ok: true }
}

/** Build and schema-validate a strict deliverNotes WindowRequest (no extra DiffComment fields, raw prompt, or callbacks). */
export function buildDeliverNotesRequest(args: {
  readonly id: number
  readonly budgetMs: number
  readonly display: NoteOwnerDisplay
  readonly target: NoteCandidate['target']
  readonly batch: CapturedNoteBatch
}): Extract<WindowRequest, { op: 'deliverNotes' }> | null {
  const candidate = {
    v: 1 as const,
    id: args.id,
    budgetMs: args.budgetMs,
    display: args.display,
    op: 'deliverNotes' as const,
    target: args.target,
    ownerKey: args.batch.ownerKey,
    notes: args.batch.notes.map((note) => ({ ...note })),
    format: args.batch.format,
    ...(args.batch.fallbackExcerpts ? { fallbackExcerpts: { ...args.batch.fallbackExcerpts } } : {})
  }
  const parsed = windowRequestSchema.safeParse(candidate)
  if (!parsed.success || parsed.data.op !== 'deliverNotes') {
    return null
  }
  return parsed.data
}
