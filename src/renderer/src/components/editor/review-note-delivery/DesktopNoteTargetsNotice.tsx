import React from 'react'
import { AlertCircle, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { useTranslate } from '@/i18n/use-translate'
import type { DiffCommentOwner } from '@/store/slices/diff-comments/diff-comment-owner'
import {
  noteCaptureFailureMessage,
  notePairedRouteUnavailableMessage,
  notePartialTargetsMessage,
  noteRefusalMessage,
  refreshNoteTargetDiscoverySession,
  type CaptureNoteBatchFailureReason,
  type DesktopNoteTargetsSnapshot
} from '@/runtime/window-ownership/note-source'

function stopPropagation(event: React.SyntheticEvent): void {
  event.stopPropagation()
}

export function DesktopNoteUnavailableNotice({
  reason,
  onRetry
}: {
  readonly reason: 'paired_route_unavailable' | 'invalid_owner'
  readonly onRetry?: () => void
}): React.JSX.Element {
  const t = useTranslate()
  return (
    <div
      data-note-targets-error={reason}
      role="status"
      className="flex flex-col gap-1.5 px-2 py-1.5 text-2xs text-muted-foreground"
      onMouseDown={stopPropagation}
      onPointerDown={stopPropagation}
    >
      <div className="flex items-start gap-1.5">
        <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
        <span className="max-w-[260px] leading-snug">
          {reason === 'paired_route_unavailable'
            ? notePairedRouteUnavailableMessage(t)
            : noteRefusalMessage('display_mismatch', undefined, t)}
        </span>
      </div>
      {onRetry ? (
        <div>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-note-targets-refresh=""
            onClick={onRetry}
          >
            <RefreshCw className="size-3" />
            {t('reviewNotes.targets.retry', 'Retry')}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

export function DesktopNoteBatchErrorNotice({
  reason
}: {
  readonly reason: CaptureNoteBatchFailureReason
}): React.JSX.Element {
  const t = useTranslate()
  return (
    <div
      data-note-batch-error={reason}
      role="status"
      className="flex items-start gap-1.5 px-2 py-1.5 text-2xs text-muted-foreground"
      onMouseDown={stopPropagation}
      onPointerDown={stopPropagation}
    >
      <AlertCircle className="mt-0.5 size-3.5 shrink-0 text-foreground" />
      <span className="max-w-[260px] leading-snug">{noteCaptureFailureMessage(reason, t)}</span>
    </div>
  )
}

export function DesktopNoteTargetsLoadingNotice(): React.JSX.Element {
  const t = useTranslate()
  return (
    <div
      role="status"
      className="flex items-center gap-2 px-2 py-1.5 text-2xs text-muted-foreground"
    >
      <LoadingSpinner className="size-3.5 shrink-0" />
      <span>{t('reviewNotes.targets.loading', 'Checking available agents…')}</span>
    </div>
  )
}

export function DesktopNoteTargetsErrorNotice({
  sessionId,
  owner,
  snapshot
}: {
  readonly sessionId: string
  readonly owner: DiffCommentOwner
  readonly snapshot: DesktopNoteTargetsSnapshot
}): React.JSX.Element {
  const t = useTranslate()
  return (
    <div
      data-note-targets-error={snapshot.errorReason ?? 'unavailable'}
      role="status"
      className="flex flex-col gap-1.5 px-2 py-1.5 text-2xs text-muted-foreground"
      onMouseDown={stopPropagation}
      onPointerDown={stopPropagation}
    >
      <div className="flex items-start gap-1.5">
        <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
        <span className="max-w-[260px] leading-snug">
          {snapshot.errorReason === 'paired_route_unavailable'
            ? notePairedRouteUnavailableMessage(t)
            : noteRefusalMessage(snapshot.errorReason ?? 'unavailable', undefined, t)}
        </span>
      </div>
      <div>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-note-targets-refresh=""
          disabled={snapshot.refreshing}
          onClick={() => refreshNoteTargetDiscoverySession(sessionId, owner)}
        >
          <RefreshCw className="size-3" />
          {t('reviewNotes.targets.refresh', 'Refresh')}
        </Button>
      </div>
    </div>
  )
}

export function DesktopNotePartialTargetsBanner({
  sessionId,
  owner,
  refreshing
}: {
  readonly sessionId: string
  readonly owner: DiffCommentOwner
  readonly refreshing: boolean
}): React.JSX.Element {
  const t = useTranslate()
  return (
    <div
      data-note-targets-partial="true"
      role="status"
      className="mx-1 mb-1 flex items-start justify-between gap-2 rounded-md border border-border bg-muted/40 px-2 py-1.5 text-2xs text-muted-foreground"
      onMouseDown={stopPropagation}
      onPointerDown={stopPropagation}
    >
      <span className="max-w-[220px] leading-snug">{notePartialTargetsMessage(t)}</span>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        data-note-targets-refresh=""
        disabled={refreshing}
        onClick={() => refreshNoteTargetDiscoverySession(sessionId, owner)}
      >
        <RefreshCw className="size-3" />
        {t('reviewNotes.targets.refresh', 'Refresh')}
      </Button>
    </div>
  )
}
