import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import {
  diffCommentSendKey,
  getNotesInFlightVersion,
  subscribeToNotesInFlight
} from '@/components/notes/delivery/notes-send-in-flight'
import {
  diffCommentOwnerKey,
  type DiffCommentOwner
} from '@/store/slices/diff-comments/diff-comment-owner'
import type { DiffCommentDeliverySnapshot } from '../../../../../shared/file-review/diff-comment-mutation'
import {
  EMPTY_UNCONFIRMED_RELEASES,
  getNoteDeliveryStatus,
  readOwnerBucketSnapshot,
  refreshOwnerReservations,
  subscribeOwnerReservationBucket,
  type NoteDeliveryStatus,
  type UnconfirmedNoteRelease
} from './note-source-reservations-store'

export {
  EMPTY_UNCONFIRMED_RELEASES,
  getNoteDeliveryStatus,
  noteReservationDispatchUnknownOnInvokeError,
  noteReservationSettledFromDeliverReceipt,
  refreshOwnerReservations,
  releaseUnconfirmedNoteEntries,
  resetNoteReservationClientForTests,
  type NoteDeliveryStatus,
  type ReleaseUnconfirmedOutcome,
  type UnconfirmedNoteRelease
} from './note-source-reservations-store'

const getServerReservationSnapshot = (): string => '0:0'

export type NoteReservationView = {
  readonly getStatus: (note: DiffCommentDeliverySnapshot) => NoteDeliveryStatus | null
  readonly getPriorUnconfirmedForNoteId: (noteId: string) => readonly UnconfirmedNoteRelease[]
  readonly priorUnconfirmed: readonly UnconfirmedNoteRelease[]
}

/** Subscribe to live reservation statuses for a mounted review-note surface; cleaned up on unmount. */
export function useNoteReservationView(
  owner: DiffCommentOwner | null,
  notes: readonly DiffCommentDeliverySnapshot[]
): NoteReservationView {
  const ownerKey = owner ? diffCommentOwnerKey(owner) : null
  const notesRef = useRef(notes)
  notesRef.current = notes
  const ownerRef = useRef(owner)
  ownerRef.current = owner
  const tokenRef = useRef<symbol | null>(null)
  if (!tokenRef.current) {
    tokenRef.current = Symbol('note-reservation-subscriber')
  }
  const subscriberToken = tokenRef.current

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const unsubInFlight = subscribeToNotesInFlight(onStoreChange)
      if (!ownerKey || !ownerRef.current) {
        return unsubInFlight
      }
      const unsubDesktop = subscribeOwnerReservationBucket({
        owner: ownerRef.current,
        ownerKey,
        token: subscriberToken,
        getNotes: () => notesRef.current,
        onChange: onStoreChange
      })
      return () => {
        unsubInFlight()
        unsubDesktop()
      }
    },
    [ownerKey, subscriberToken]
  )
  const getSnapshot = useCallback(
    () => `${readOwnerBucketSnapshot(ownerKey).version}:${getNotesInFlightVersion()}`,
    [ownerKey]
  )
  const snapshotKey = useSyncExternalStore(subscribe, getSnapshot, getServerReservationSnapshot)

  const notesVersionKey = useMemo(
    () => (owner ? notes.map((note) => diffCommentSendKey(owner, note)).join('\n') : ''),
    [owner, notes]
  )

  useEffect(() => {
    if (!ownerRef.current || !ownerKey) {
      return
    }
    void refreshOwnerReservations(ownerRef.current, { force: false })
  }, [ownerKey, notesVersionKey])

  return useMemo<NoteReservationView>(() => {
    const { priorById, priorAll } = readOwnerBucketSnapshot(ownerKey)
    return {
      getStatus: (note) => (owner ? getNoteDeliveryStatus(owner, note) : null),
      getPriorUnconfirmedForNoteId: (noteId) =>
        priorById?.get(noteId) ?? EMPTY_UNCONFIRMED_RELEASES,
      priorUnconfirmed: priorAll
    }
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- snapshotKey and notesVersionKey invalidate memoized lookups.
  }, [owner, ownerKey, snapshotKey, notesVersionKey])
}
