import { AlertCircle, AlertTriangle, RefreshCw, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import type { InlineChatCopy } from '@/i18n/inline-chat-copy'
import type { Translate } from '@/i18n/use-translate'

function preventSelectionLossOnMouseDown(event: React.MouseEvent): void {
  event.preventDefault()
}

export type InlineChatFileDrawerBannersProps = {
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly isLargeDiffLimited: boolean
  readonly renameLookupTimedOut: boolean
  readonly renameLimitExceeded: boolean
  readonly unavailableLabel: string | null
  readonly actionError: string | null
  readonly formattedLoadError: string | null
  readonly copy: InlineChatCopy
  readonly t: Translate
  readonly onRetry?: () => void
  readonly onDismissActionError?: () => void
}

export function InlineChatFileDrawerBanners({
  status,
  isLargeDiffLimited,
  renameLookupTimedOut,
  renameLimitExceeded,
  unavailableLabel,
  actionError,
  formattedLoadError,
  copy,
  t,
  onRetry,
  onDismissActionError
}: InlineChatFileDrawerBannersProps): React.JSX.Element {
  return (
    <>
      {isLargeDiffLimited ? (
        <div
          data-inline-chat-drawer-banner="large-diff"
          className="flex items-start gap-2 border-b border-status-warning-border bg-status-warning-background px-3 py-2 text-2xs text-status-warning-text"
        >
          <AlertTriangle
            className="mt-0.5 size-3.5 shrink-0 text-status-warning-foreground"
            aria-hidden="true"
          />
          <p className="min-w-0 flex-1 leading-snug">{copy.largeDiffDisabled}</p>
        </div>
      ) : null}

      {renameLookupTimedOut ? (
        <div
          data-inline-chat-drawer-banner="rename-timeout"
          className="flex items-start gap-2 border-b border-status-warning-border bg-status-warning-background px-3 py-2 text-2xs text-status-warning-text"
        >
          <AlertTriangle
            className="mt-0.5 size-3.5 shrink-0 text-status-warning-foreground"
            aria-hidden="true"
          />
          <p className="min-w-0 flex-1 leading-snug">{copy.renameLookupTimedOut}</p>
        </div>
      ) : null}

      {renameLimitExceeded ? (
        <div
          data-inline-chat-drawer-banner="rename-limit"
          className="flex items-start gap-2 border-b border-status-warning-border bg-status-warning-background px-3 py-2 text-2xs text-status-warning-text"
        >
          <AlertTriangle
            className="mt-0.5 size-3.5 shrink-0 text-status-warning-foreground"
            aria-hidden="true"
          />
          <p className="min-w-0 flex-1 leading-snug">{copy.renameLimitExceeded}</p>
        </div>
      ) : null}

      {unavailableLabel !== null ? (
        <div
          data-inline-chat-drawer-banner="repo-unavailable"
          className="flex items-center gap-2 border-b border-border bg-muted px-3 py-2 text-2xs text-muted-foreground"
        >
          <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 leading-snug">{unavailableLabel}</span>
          {onRetry ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              onMouseDown={preventSelectionLossOnMouseDown}
              onClick={onRetry}
            >
              <RefreshCw className="size-3" aria-hidden="true" />
              {t('auto.components.editor.EditorContent.2a512bb46a', 'Retry')}
            </Button>
          ) : null}
        </div>
      ) : null}

      {actionError !== null ? (
        <div
          role="alert"
          data-inline-chat-drawer-banner="action-error"
          className="flex items-start gap-2 border-b border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <p className="min-w-0 flex-1 leading-snug">{actionError}</p>
          {onDismissActionError ? (
            <Button
              type="button"
              variant="ghost-muted"
              size="icon-xs"
              aria-label={copy.close}
              onMouseDown={preventSelectionLossOnMouseDown}
              onClick={onDismissActionError}
            >
              <X className="size-3.5" aria-hidden="true" />
            </Button>
          ) : null}
        </div>
      ) : null}

      {status === 'ready' && formattedLoadError !== null ? (
        <div
          role="alert"
          data-inline-chat-drawer-banner="refresh-error"
          className="flex items-center gap-2 border-b border-destructive/30 bg-destructive/10 px-3 py-2 text-2xs text-destructive"
        >
          <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{formattedLoadError}</span>
          {onRetry ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              onMouseDown={preventSelectionLossOnMouseDown}
              onClick={onRetry}
            >
              {t('auto.components.editor.EditorContent.2a512bb46a', 'Retry')}
            </Button>
          ) : null}
        </div>
      ) : null}
    </>
  )
}
