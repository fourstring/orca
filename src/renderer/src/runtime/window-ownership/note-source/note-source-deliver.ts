import {
  diffCommentSendKey,
  holdNotesForSend
} from '@/components/notes/delivery/notes-send-in-flight'
import { readOwnedDiffComments } from '@/store/slices/diff-comments/diff-comment-owner'
import type { AppState } from '@/store/types'
import type { NoteReservationConflict } from '../../../../../shared/window-ownership/window-note-reservation'
import type {
  WindowReceipt,
  WindowRefusal,
  WindowUnknown
} from '../../../../../shared/window-ownership/window-request'
import {
  buildDeliverNotesRequest,
  verifyCapturedNoteBatchBeforeSend,
  type CapturedNoteBatch,
  type NoteBatchVerificationResult
} from './note-source-batch'
import {
  hasCurrentWindowShareForDisplay,
  resolveNoteSourceRoutingMode,
  sameNoteDisplay,
  sameNoteDisplayWorkspace
} from './note-source-display'
import {
  getNoteDeliveryStatus,
  noteReservationDispatchUnknownOnInvokeError,
  noteReservationSettledFromDeliverReceipt,
  refreshOwnerReservations
} from './note-source-reservations-store'
import type { DesktopNoteTargetItem } from './note-source-targets'

export const DELIVER_NOTES_BUDGET_MS = 15000

export type DesktopNoteDeliveryOutcome =
  | {
      readonly kind: 'delivered'
      readonly stage: 'recorded' | 'submitted'
      readonly windowKey: string
      readonly tabId: string
    }
  | {
      readonly kind: 'unconfirmed'
      readonly stage: WindowUnknown['stage']
      readonly reason: WindowUnknown['reason'] | 'ipc_error'
    }
  | {
      readonly kind: 'not_executed'
      readonly reason: WindowRefusal['reason'] | 'unavailable'
      readonly noteConflict?: NoteReservationConflict
    }
  | {
      readonly kind: 'batch_invalid'
      readonly reason: Extract<NoteBatchVerificationResult, { ok: false }>['reason']
    }

/**
 * Shared desktop deliverNotes sender used by both dropdown menu and sidebar picker.
 * Verifies the whole captured batch before sending, never drops items silently, never falls back
 * to single-window sendMessageToAgent, and never triggers legacy double cleanup on completion.
 */
export async function deliverCapturedNoteBatch(args: {
  readonly batch: CapturedNoteBatch
  readonly targetItem: DesktopNoteTargetItem
  readonly getState: () => AppState
}): Promise<DesktopNoteDeliveryOutcome> {
  const { batch, targetItem, getState } = args
  const requests = typeof window !== 'undefined' ? window.api?.ownership?.requests : undefined
  if (!requests) {
    return { kind: 'not_executed', reason: 'unsupported' }
  }
  const routing = resolveNoteSourceRoutingMode(batch.owner)
  if (routing.mode !== 'desktop-multi-window') {
    return {
      kind: 'not_executed',
      reason:
        routing.mode === 'desktop-unavailable' && routing.reason === 'paired_route_unavailable'
          ? 'stale_layout'
          : 'unsupported'
    }
  }
  if (!hasCurrentWindowShareForDisplay(routing.display)) {
    return { kind: 'not_executed', reason: 'no_share' }
  }
  if (!sameNoteDisplay(targetItem.discoveredDisplay, routing.display)) {
    return {
      kind: 'not_executed',
      reason: sameNoteDisplayWorkspace(targetItem.discoveredDisplay, routing.display)
        ? 'stale_layout'
        : 'display_mismatch'
    }
  }
  const verification = verifyCapturedNoteBatchBeforeSend(
    readOwnedDiffComments(getState(), batch.owner),
    batch,
    (owner, note) => getNoteDeliveryStatus(owner, note)?.state ?? null
  )
  if (!verification.ok) {
    return { kind: 'batch_invalid', reason: verification.reason }
  }
  const request = buildDeliverNotesRequest({
    id: requests.nextId(),
    budgetMs: DELIVER_NOTES_BUDGET_MS,
    display: routing.display,
    target: targetItem.target,
    batch
  })
  if (!request) {
    return { kind: 'batch_invalid', reason: 'invalid_batch' }
  }

  const holdKeys = batch.notes.map((note) => diffCommentSendKey(batch.owner, note))
  const holdDeferred = Promise.withResolvers<void>()
  // Hold without onDelivered: pending_cleanup takeover owns conditional cleanup on desktop multi-window.
  holdNotesForSend(holdKeys, holdDeferred.promise)

  let receipt: WindowReceipt
  try {
    receipt = await requests.deliverNotes(request)
  } catch {
    noteReservationDispatchUnknownOnInvokeError(batch.owner, batch.notes)
    await refreshOwnerReservations(batch.owner, { force: true })
    holdDeferred.resolve()
    return { kind: 'unconfirmed', stage: 'dispatched', reason: 'ipc_error' }
  }

  noteReservationSettledFromDeliverReceipt(batch.owner, batch.notes, receipt)
  holdDeferred.resolve()

  if (
    receipt.status === 'completed' &&
    (receipt.stage === 'recorded' || receipt.stage === 'submitted')
  ) {
    return {
      kind: 'delivered',
      stage: receipt.stage,
      windowKey: receipt.windowKey,
      tabId: receipt.tabId
    }
  }
  if (receipt.status === 'unknown') {
    return {
      kind: 'unconfirmed',
      stage: receipt.stage,
      reason: receipt.reason
    }
  }
  if (receipt.status === 'notExecuted') {
    return {
      kind: 'not_executed',
      reason: receipt.reason,
      ...(receipt.noteConflict ? { noteConflict: receipt.noteConflict } : {})
    }
  }
  return { kind: 'not_executed', reason: 'invalid_request' }
}
