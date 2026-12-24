import { translate } from '@/i18n/i18n'
import type { Translate } from '@/i18n/use-translate'
import type {
  NoteReservationConflict,
  NoteReservationRefusalReason,
  NoteReservationStage
} from '../../../../../shared/window-ownership/window-note-reservation'
import type {
  WindowRefusal,
  WindowUnknown
} from '../../../../../shared/window-ownership/window-request'
import type {
  CaptureNoteBatchFailureReason,
  NoteBatchVerificationResult
} from './note-source-batch'

export function noteCaptureFailureMessage(
  reason: CaptureNoteBatchFailureReason,
  t: Translate = translate
): string {
  switch (reason) {
    case 'too_many_notes':
      return t(
        'reviewNotes.delivery.tooManyNotes',
        'Too many notes selected (maximum 128 per send). Send one file or fewer notes at a time.'
      )
    case 'note_too_large':
    case 'payload_too_large':
      return t(
        'reviewNotes.delivery.payloadTooLarge',
        'Selected notes exceed the delivery size limit. Shorten long notes or send fewer at a time.'
      )
    case 'empty':
    case 'invalid_batch':
      return t(
        'reviewNotes.delivery.invalidBatch',
        'Could not prepare this batch of notes for delivery.'
      )
  }
}

export function noteBatchVerificationMessage(
  reason: Extract<NoteBatchVerificationResult, { ok: false }>['reason'],
  t: Translate = translate
): string {
  switch (reason) {
    case 'reserved_in_flight':
      return t('reviewNotes.delivery.alreadySending', 'These notes are already being sent.')
    case 'reserved_unconfirmed':
      return t(
        'reviewNotes.delivery.unconfirmedBlocked',
        'Some notes have an unconfirmed delivery. Check the target agent and unlock before sending again.'
      )
    case 'reserved_pending_cleanup':
      return t(
        'reviewNotes.delivery.pendingCleanupBlocked',
        'These notes were already delivered and are awaiting removal.'
      )
    case 'stale_selection':
      return t(
        'reviewNotes.delivery.staleSelection',
        'Notes changed before sending. Review the updated notes and try again.'
      )
    case 'owner_unavailable':
      return t(
        'reviewNotes.delivery.ownerUnavailable',
        'This workspace copy is no longer available.'
      )
    case 'invalid_batch':
      return t(
        'reviewNotes.delivery.invalidBatch',
        'Could not prepare this batch of notes for delivery.'
      )
  }
}

export function noteConflictMessage(
  conflict: NoteReservationConflict,
  t: Translate = translate
): string {
  switch (conflict) {
    case 'in_flight':
      return t('reviewNotes.delivery.alreadySending', 'These notes are already being sent.')
    case 'unconfirmed':
      return t(
        'reviewNotes.delivery.unconfirmedBlocked',
        'Some notes have an unconfirmed delivery. Check the target agent and unlock before sending again.'
      )
    case 'pending_cleanup':
    case 'already_cleaned':
      return t(
        'reviewNotes.delivery.pendingCleanupBlocked',
        'These notes were already delivered and are awaiting removal.'
      )
    case 'capacity':
      return t(
        'reviewNotes.delivery.reservationFull',
        'Too many pending note deliveries are in progress. Wait or clear unconfirmed items first.'
      )
  }
}

export function noteUnconfirmedMessage(
  stage: NoteReservationStage | WindowUnknown['stage'] | undefined,
  t: Translate = translate
): string {
  if (stage === 'pasted') {
    return t(
      'reviewNotes.delivery.unconfirmedPasted',
      'Notes may have been pasted without submitting. Check the target agent before sending again.'
    )
  }
  return t(
    'reviewNotes.delivery.unconfirmedGeneric',
    'Delivery could not be confirmed. Check the target agent before sending again.'
  )
}

export function notePriorUnconfirmedMessage(
  stage: NoteReservationStage | undefined,
  t: Translate = translate
): string {
  if (stage === 'pasted') {
    return t(
      'reviewNotes.delivery.priorUnconfirmedPasted',
      'An earlier version may have been pasted without submitting. Check the target agent to clear its lock; your edited note can still be sent.'
    )
  }
  return t(
    'reviewNotes.delivery.priorUnconfirmedGeneric',
    'An earlier version has an unconfirmed delivery. Check the target agent to clear its lock; your edited note can still be sent.'
  )
}

export function noteRefusalMessage(
  reason: WindowRefusal['reason'] | NoteReservationRefusalReason | 'unavailable',
  noteConflict?: NoteReservationConflict,
  t: Translate = translate
): string {
  if (noteConflict) {
    return noteConflictMessage(noteConflict, t)
  }
  switch (reason) {
    case 'stale_layout':
    case 'layout_unavailable':
      return t(
        'reviewNotes.delivery.layoutUnavailable',
        'Workspace layout is updating or reconnecting. Refresh and try again.'
      )
    case 'moved':
    case 'binding_changed':
    case 'missing_tab':
    case 'missing_group':
      return t(
        'reviewNotes.delivery.targetChanged',
        'The target agent changed or moved. Refresh the list and try again.'
      )
    case 'window_unavailable':
    case 'no_share':
    case 'owner_empty':
    case 'display_mismatch':
      return t(
        'reviewNotes.delivery.windowUnavailable',
        'The target window is no longer available for this workspace.'
      )
    case 'busy':
      return t(
        'reviewNotes.delivery.targetBusy',
        'Target agent is busy or cannot accept notes right now.'
      )
    case 'timeout':
      return t('reviewNotes.delivery.timeout', 'Timed out waiting for the target window.')
    case 'unsupported':
      return t(
        'reviewNotes.delivery.unsupported',
        'Cross-window note delivery is not ready in this window yet.'
      )
    case 'ambiguous_group':
    case 'ambiguous_tab':
    case 'cancelled':
    case 'forbidden':
    case 'id_conflict':
    case 'invalid_request':
    case 'not_found':
    case 'owner_mismatch':
    case 'unavailable':
    case 'version_mismatch':
    case 'wrong_state':
      return t('reviewNotes.delivery.failed', 'Could not deliver notes to the selected agent.')
  }
}

export function notePartialTargetsMessage(t: Translate = translate): string {
  return t(
    'reviewNotes.targets.partial',
    'Some windows could not be reached. Verified agents are listed below.'
  )
}

export function notePairedRouteUnavailableMessage(t: Translate = translate): string {
  return t(
    'reviewNotes.targets.pairedReconnecting',
    'Workspace layout is reconnecting. Try again once connected.'
  )
}

export function notePendingCleanupLabel(t: Translate = translate): string {
  return t('reviewNotes.delivery.pendingCleanupLabel', 'Delivered · pending removal')
}

export function noteReleaseUnconfirmedLabel(t: Translate = translate): string {
  return t('reviewNotes.delivery.releaseUnconfirmed', 'Mark checked & unlock')
}

export function noteReleasePriorUnconfirmedLabel(t: Translate = translate): string {
  return t('reviewNotes.delivery.releasePriorUnconfirmed', 'Clear earlier lock')
}

export function noteReleaseUnconfirmedNotice(t: Translate = translate): string {
  return t('reviewNotes.delivery.releaseUnconfirmedDone', 'Lock cleared. Notes were not resent.')
}

export function noteRefreshStatusLabel(t: Translate = translate): string {
  return t('reviewNotes.delivery.refreshStatus', 'Refresh status')
}
