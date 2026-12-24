import React, { useMemo, useState } from 'react'
import { AlertCircle, Check, RefreshCw, Unlock } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { useTranslate } from '@/i18n/use-translate'
import type { DiffCommentOwner } from '@/store/slices/diff-comments/diff-comment-owner'
import type { DiffCommentDeliverySnapshot } from '../../../../../shared/file-review/diff-comment-mutation'
import type { NoteReservationStage } from '../../../../../shared/window-ownership/window-note-reservation'
import {
  notePendingCleanupLabel,
  notePriorUnconfirmedMessage,
  noteRefreshStatusLabel,
  noteRefusalMessage,
  noteReleasePriorUnconfirmedLabel,
  noteReleaseUnconfirmedLabel,
  noteReleaseUnconfirmedNotice,
  noteUnconfirmedMessage,
  refreshOwnerReservations,
  releaseUnconfirmedNoteEntries,
  useNoteReservationView,
  type UnconfirmedNoteRelease
} from '@/runtime/window-ownership/note-source'

const stopPropagation = (event: React.SyntheticEvent): void => {
  event.stopPropagation()
}

function useReleaseUnconfirmedAction(
  owner: DiffCommentOwner | null,
  onReleased?: () => void
): {
  readonly releasing: boolean
  readonly refreshing: boolean
  readonly releaseEntries: (entries: readonly UnconfirmedNoteRelease[]) => void
  readonly refreshStatus: () => void
} {
  const t = useTranslate()
  const [releasing, setReleasing] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const releaseEntries = (entries: readonly UnconfirmedNoteRelease[]): void => {
    if (!owner || releasing || entries.length === 0) {
      return
    }
    // Capture the exact release handles shown to the user before invoking IPC.
    const captured = entries.slice()
    setReleasing(true)
    void releaseUnconfirmedNoteEntries(owner, captured)
      .then((outcome) => {
        if (outcome.ok) {
          toast.info(noteReleaseUnconfirmedNotice(t))
          onReleased?.()
          return
        }
        toast.info(
          noteRefusalMessage(
            outcome.reason === 'missing_release_id' ? 'invalid_request' : outcome.reason,
            undefined,
            t
          )
        )
      })
      .finally(() => {
        setReleasing(false)
      })
  }
  const refreshStatus = (): void => {
    if (!owner || refreshing) {
      return
    }
    setRefreshing(true)
    void refreshOwnerReservations(owner, { force: true }).finally(() => {
      setRefreshing(false)
    })
  }
  return { releasing, refreshing, releaseEntries, refreshStatus }
}

/** Inline delivery state for a single Review Note card; keeps prior V1 unconfirmed separate from V2. */
export function NoteCardDeliveryStatus({
  owner,
  note
}: {
  readonly owner: DiffCommentOwner
  readonly note: DiffCommentDeliverySnapshot
}): React.JSX.Element | null {
  const t = useTranslate()
  const single = useMemo(() => [note], [note])
  const view = useNoteReservationView(owner, single)
  const current = view.getStatus(note)
  const priorReleases = view.getPriorUnconfirmedForNoteId(note.id)
  const { releasing, refreshing, releaseEntries, refreshStatus } =
    useReleaseUnconfirmedAction(owner)

  if (!current && priorReleases.length === 0) {
    return null
  }

  return (
    <div
      className="mt-1.5 flex flex-col gap-1.5"
      onMouseDown={stopPropagation}
      onClick={stopPropagation}
    >
      {current?.state === 'in_flight' ? (
        <div
          data-note-delivery-state="in_flight"
          role="status"
          className="flex items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2 py-1 text-2xs text-muted-foreground"
        >
          <LoadingSpinner className="size-3 shrink-0" />
          <span>{t('components.notes.sendButton.sending', 'Sending…')}</span>
        </div>
      ) : null}
      {current?.state === 'pending_cleanup' ? (
        <div
          data-note-delivery-state="pending_cleanup"
          role="status"
          className="flex items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2 py-1 text-2xs text-muted-foreground"
        >
          <Check className="size-3 shrink-0" />
          <span>{notePendingCleanupLabel(t)}</span>
        </div>
      ) : null}
      {current?.state === 'unconfirmed' ? (
        <div
          data-note-delivery-state="unconfirmed"
          role="status"
          className="flex flex-col gap-1.5 rounded-md border border-border bg-muted/50 px-2 py-1.5 text-2xs text-foreground"
        >
          <div className="flex items-start gap-1.5 text-muted-foreground">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0 text-foreground" />
            <span className="leading-snug">{noteUnconfirmedMessage(current.stage, t)}</span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-note-release-unconfirmed=""
              disabled={releasing || !current.release}
              onClick={() => {
                if (current.release) {
                  releaseEntries([current.release])
                }
              }}
            >
              <Unlock className="size-3" />
              {noteReleaseUnconfirmedLabel(t)}
            </Button>
            {!current.release ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-note-refresh-status=""
                disabled={refreshing}
                onClick={refreshStatus}
              >
                <RefreshCw className="size-3" />
                {noteRefreshStatusLabel(t)}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {priorReleases.length > 0 ? (
        <div
          data-note-prior-unconfirmed="true"
          role="status"
          className="flex flex-col gap-1.5 rounded-md border border-border bg-muted/35 px-2 py-1.5 text-2xs text-muted-foreground"
        >
          <div className="flex items-start gap-1.5">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
            <span className="leading-snug">
              {notePriorUnconfirmedMessage(priorReleases[0]?.stage, t)}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {priorReleases.map((entry, index) => (
              <Button
                key={entry.releaseId}
                type="button"
                variant="outline"
                size="xs"
                data-note-release-unconfirmed="prior"
                disabled={releasing}
                onClick={() => releaseEntries([entry])}
              >
                <Unlock className="size-3" />
                {priorReleases.length > 1
                  ? `${noteReleasePriorUnconfirmedLabel(t)} (${index + 1})`
                  : noteReleasePriorUnconfirmedLabel(t)}
              </Button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  )
}

/** Menu-level unconfirmed / pending-cleanup notices inside NotesSendMenu. */
export function NoteMenuDeliveryStatusSection({
  owner,
  currentUnconfirmedCount,
  currentUnconfirmedReleases,
  currentUnconfirmedStage,
  priorUnconfirmedReleases,
  pendingCleanupCount,
  hasDeliverableNotes,
  onReleased
}: {
  readonly owner: DiffCommentOwner | null
  readonly currentUnconfirmedCount: number
  readonly currentUnconfirmedReleases: readonly UnconfirmedNoteRelease[]
  readonly currentUnconfirmedStage?: NoteReservationStage
  readonly priorUnconfirmedReleases: readonly UnconfirmedNoteRelease[]
  readonly pendingCleanupCount: number
  readonly hasDeliverableNotes: boolean
  readonly onReleased?: () => void
}): React.JSX.Element | null {
  const t = useTranslate()
  const { releasing, refreshing, releaseEntries, refreshStatus } = useReleaseUnconfirmedAction(
    owner,
    onReleased
  )
  const showPendingCleanupOnly =
    !hasDeliverableNotes && currentUnconfirmedCount === 0 && pendingCleanupCount > 0

  if (
    currentUnconfirmedCount === 0 &&
    priorUnconfirmedReleases.length === 0 &&
    !showPendingCleanupOnly
  ) {
    return null
  }

  return (
    <div
      className="flex flex-col gap-1.5 border-b border-border px-2 py-1.5"
      onMouseDown={stopPropagation}
      onPointerDown={stopPropagation}
      onClick={stopPropagation}
    >
      {currentUnconfirmedCount > 0 ? (
        <div
          data-note-delivery-state="unconfirmed"
          role="status"
          className="flex flex-col gap-1.5 rounded-md border border-border bg-muted/50 px-2 py-1.5 text-2xs"
        >
          <div className="flex items-start gap-1.5 text-muted-foreground">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0 text-foreground" />
            <span className="max-w-[260px] leading-snug">
              {noteUnconfirmedMessage(currentUnconfirmedStage, t)}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-note-release-unconfirmed=""
              disabled={releasing || currentUnconfirmedReleases.length === 0}
              onClick={() => releaseEntries(currentUnconfirmedReleases)}
            >
              <Unlock className="size-3" />
              {noteReleaseUnconfirmedLabel(t)}
            </Button>
            {currentUnconfirmedReleases.length === 0 ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-note-refresh-status=""
                disabled={refreshing}
                onClick={refreshStatus}
              >
                <RefreshCw className="size-3" />
                {noteRefreshStatusLabel(t)}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {priorUnconfirmedReleases.length > 0 ? (
        <div
          data-note-prior-unconfirmed="true"
          role="status"
          className="flex flex-col gap-1.5 rounded-md border border-border bg-muted/35 px-2 py-1.5 text-2xs text-muted-foreground"
        >
          <div className="flex items-start gap-1.5">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
            <span className="max-w-[260px] leading-snug">
              {notePriorUnconfirmedMessage(priorUnconfirmedReleases[0]?.stage, t)}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {priorUnconfirmedReleases.map((entry, index) => (
              <Button
                key={entry.releaseId}
                type="button"
                variant="outline"
                size="xs"
                data-note-release-unconfirmed="prior"
                disabled={releasing}
                onClick={() => releaseEntries([entry])}
              >
                <Unlock className="size-3" />
                {priorUnconfirmedReleases.length > 1
                  ? `${noteReleasePriorUnconfirmedLabel(t)} (${index + 1})`
                  : noteReleasePriorUnconfirmedLabel(t)}
              </Button>
            ))}
          </div>
        </div>
      ) : null}
      {showPendingCleanupOnly ? (
        <div
          data-note-delivery-state="pending_cleanup"
          role="status"
          className="flex items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2 py-1 text-2xs text-muted-foreground"
        >
          <Check className="size-3 shrink-0" />
          <span>{notePendingCleanupLabel(t)}</span>
        </div>
      ) : null}
    </div>
  )
}
