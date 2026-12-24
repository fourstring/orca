import type { DiffCommentOwner } from '@/store/slices/diff-comments/diff-comment-owner'
import type { DiffCommentDeliverySnapshot } from '@/store/slices/diff-comments/create-diff-comments-slice'
import type {
  NoteReservationStage,
  NoteReservationState
} from '../../../../../shared/window-ownership/window-note-reservation'
import {
  captureNoteDeliveryBatchResult,
  type CaptureNoteBatchFailureReason,
  type CapturedNoteBatch,
  type NoteDeliveryFormat,
  type NoteReservationView,
  type UnconfirmedNoteRelease
} from '@/runtime/window-ownership/note-source'

export type NotesSendMenuScope<TNote> = {
  id: string
  label: string
  notes: readonly TNote[]
  /** The prompt for the notes this send carries: notes another send holds are left out. */
  formatPrompt: (notes: readonly TNote[]) => string
  /** Explicit Review Notes format for structured desktop multi-window delivery. */
  deliveryFormat?: NoteDeliveryFormat
  /** Source markdown content used only to extract fallbackExcerpts for notes without selectedText. */
  markdownContent?: string
  /** All notes in this scope (including already sent), used to scope prior-version unconfirmed locks. */
  trackedNotes?: readonly TNote[]
  /** True ONLY for worktree-wide scopes (never single-file Markdown or single-file Diff scopes). */
  includesWholeOwner?: boolean
}

export type ClassifiedNotesScope<TNote extends DiffCommentDeliverySnapshot> =
  NotesSendMenuScope<TNote> & {
    readonly rawCount: number
    readonly inFlightCount: number
    readonly pendingCleanupCount: number
    readonly currentUnconfirmedCount: number
    readonly currentUnconfirmedReleases: readonly UnconfirmedNoteRelease[]
    readonly currentUnconfirmedStage?: NoteReservationStage
    readonly priorUnconfirmedReleases: readonly UnconfirmedNoteRelease[]
    readonly capturedBatch: CapturedNoteBatch | null
    readonly captureError?: CaptureNoteBatchFailureReason
  }

function dedupeReleases(
  entries: readonly UnconfirmedNoteRelease[]
): readonly UnconfirmedNoteRelease[] {
  if (entries.length <= 1) {
    return entries
  }
  const seenReleaseIds = new Set<string>()
  const out: UnconfirmedNoteRelease[] = []
  for (const entry of entries) {
    if (!seenReleaseIds.has(entry.releaseId)) {
      seenReleaseIds.add(entry.releaseId)
      out.push(entry)
    }
  }
  return out
}

export function classifyNotesScopes<TNote extends DiffCommentDeliverySnapshot>(
  owner: DiffCommentOwner | null,
  scopes: readonly NotesSendMenuScope<TNote>[],
  reservationView: NoteReservationView
): ClassifiedNotesScope<TNote>[] {
  return scopes.map((scope) => {
    if (!owner) {
      return {
        ...scope,
        notes: [],
        rawCount: scope.notes.length,
        inFlightCount: 0,
        pendingCleanupCount: 0,
        currentUnconfirmedCount: 0,
        currentUnconfirmedReleases: [],
        priorUnconfirmedReleases: [],
        capturedBatch: null
      }
    }
    const unlocked: TNote[] = []
    let inFlightCount = 0
    let pendingCleanupCount = 0
    let currentUnconfirmedCount = 0
    const currentReleases: UnconfirmedNoteRelease[] = []
    let currentStage: NoteReservationStage | undefined
    const priorReleases: UnconfirmedNoteRelease[] = []
    const trackedIds = new Set<string>()

    for (const note of scope.notes) {
      trackedIds.add(note.id)
      const status = reservationView.getStatus(note)
      if (!status) {
        unlocked.push(note)
        continue
      }
      if (status.state === 'in_flight') {
        inFlightCount += 1
      } else if (status.state === 'pending_cleanup') {
        pendingCleanupCount += 1
      } else if (status.state === 'unconfirmed') {
        currentUnconfirmedCount += 1
        if (status.stage === 'pasted' || !currentStage) {
          currentStage = status.stage
        }
        if (status.release) {
          currentReleases.push(status.release)
        }
      }
    }

    if (scope.trackedNotes) {
      for (const note of scope.trackedNotes) {
        trackedIds.add(note.id)
      }
    }
    for (const noteId of trackedIds) {
      for (const prior of reservationView.getPriorUnconfirmedForNoteId(noteId)) {
        priorReleases.push(prior)
      }
    }
    if (scope.includesWholeOwner === true && reservationView.priorUnconfirmed.length > 0) {
      priorReleases.push(...reservationView.priorUnconfirmed)
    }

    const captureResult =
      unlocked.length > 0
        ? captureNoteDeliveryBatchResult({
            owner,
            notes: unlocked,
            format: scope.deliveryFormat ?? 'diff',
            markdownContent: scope.markdownContent
          })
        : null

    return {
      ...scope,
      notes: unlocked,
      rawCount: scope.notes.length,
      inFlightCount,
      pendingCleanupCount,
      currentUnconfirmedCount,
      currentUnconfirmedReleases: dedupeReleases(currentReleases),
      ...(currentStage ? { currentUnconfirmedStage: currentStage } : {}),
      priorUnconfirmedReleases: dedupeReleases(priorReleases),
      capturedBatch: captureResult?.ok ? captureResult.batch : null,
      ...(captureResult && !captureResult.ok ? { captureError: captureResult.reason } : {})
    }
  })
}

export function collectUniqueScopeNotes<TNote extends DiffCommentDeliverySnapshot>(
  scopes: readonly NotesSendMenuScope<TNote>[]
): TNote[] {
  const byId = new Map<string, TNote>()
  for (const scope of scopes) {
    for (const note of scope.notes) {
      if (!byId.has(note.id)) {
        byId.set(note.id, note)
      }
    }
    if (scope.trackedNotes) {
      for (const note of scope.trackedNotes) {
        if (!byId.has(note.id)) {
          byId.set(note.id, note)
        }
      }
    }
  }
  return [...byId.values()]
}

/** When defaultScopeId is explicit, never fall back from a locked scope (e.g. file) to another (e.g. all). */
export function selectDefaultScope<TNote extends DiffCommentDeliverySnapshot>(
  sendableScopes: readonly ClassifiedNotesScope<TNote>[],
  defaultScopeId: string | undefined
): ClassifiedNotesScope<TNote> | null {
  if (defaultScopeId !== undefined) {
    const requested = sendableScopes.find((scope) => scope.id === defaultScopeId) ?? null
    return requested && requested.notes.length > 0 ? requested : null
  }
  return sendableScopes.find((scope) => scope.notes.length > 0) ?? null
}

export function lockedDeliveryStateOfScope<TNote extends DiffCommentDeliverySnapshot>(
  scope: ClassifiedNotesScope<TNote> | null
): NoteReservationState | undefined {
  if (!scope || scope.notes.length > 0) {
    return undefined
  }
  if (scope.currentUnconfirmedCount > 0) {
    return 'unconfirmed'
  }
  if (scope.inFlightCount > 0) {
    return 'in_flight'
  }
  if (scope.pendingCleanupCount > 0) {
    return 'pending_cleanup'
  }
  return undefined
}

export function selectMenuStatusScope<TNote extends DiffCommentDeliverySnapshot>(
  sendableScopes: readonly ClassifiedNotesScope<TNote>[],
  defaultScopeId: string | undefined
): ClassifiedNotesScope<TNote> | null {
  return (
    (defaultScopeId !== undefined
      ? sendableScopes.find((scope) => scope.id === defaultScopeId)
      : undefined) ??
    sendableScopes[0] ??
    null
  )
}
