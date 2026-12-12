import { useCallback, useState } from 'react'
import { AlertCircle, GitBranch, Loader2, Unlink, X } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import type { InlineChatCopy } from '@/i18n/inline-chat-copy'

function InlineChatErrorBannerStrip({
  message,
  closeLabel,
  onDismiss
}: {
  message: string
  closeLabel: string
  onDismiss: () => void
}): React.JSX.Element {
  return (
    <div
      role="alert"
      data-inline-chat-banner="error"
      className="flex items-start gap-2 border-t border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-xs"
    >
      <AlertCircle className="mt-0.5 size-3.5 shrink-0 text-destructive" aria-hidden="true" />
      <p className="min-w-0 flex-1 leading-snug text-destructive">{message}</p>
      <Button
        type="button"
        variant="ghost-muted"
        size="icon-xs"
        aria-label={closeLabel}
        onClick={onDismiss}
        className="-my-0.5"
      >
        <X className="size-3.5" aria-hidden="true" />
      </Button>
    </div>
  )
}

function DismissibleExternalErrorBanner({
  message,
  closeLabel
}: {
  message: string
  closeLabel: string
}): React.JSX.Element | null {
  const [dismissed, setDismissed] = useState(false)
  const handleDismiss = useCallback(() => {
    setDismissed(true)
  }, [])

  if (dismissed) {
    return null
  }
  return (
    <InlineChatErrorBannerStrip
      message={message}
      closeLabel={closeLabel}
      onDismiss={handleDismiss}
    />
  )
}

export type InlineChatWindowHeaderBannersProps = {
  copy: InlineChatCopy
  unanchoredReason: string | null
  showForeignWorktree: boolean
  canBranchInWorkspace: boolean
  isBranching: boolean
  isActionBusy: boolean
  showNoApprovalWarning: boolean
  localErrorMessage: string | null
  externalErrorMessage: string | null
  onBranchInWorkspace?: () => void
  onClearLocalError: () => void
  onDismissExternalError?: () => void
}

export function InlineChatWindowHeaderBanners({
  copy,
  unanchoredReason,
  showForeignWorktree,
  canBranchInWorkspace,
  isBranching,
  isActionBusy,
  showNoApprovalWarning,
  localErrorMessage,
  externalErrorMessage,
  onBranchInWorkspace,
  onClearLocalError,
  onDismissExternalError
}: InlineChatWindowHeaderBannersProps): React.JSX.Element | null {
  const hasAnyBanner =
    unanchoredReason !== null ||
    showForeignWorktree ||
    showNoApprovalWarning ||
    localErrorMessage !== null ||
    externalErrorMessage !== null

  if (!hasAnyBanner) {
    return null
  }

  return (
    <div data-slot="inline-chat-header-banners" className="empty:hidden">
      {unanchoredReason !== null ? (
        <div
          data-inline-chat-banner="unanchored"
          className="flex items-start gap-2 border-t border-status-warning-border bg-status-warning-background px-2.5 py-1.5 text-xs"
        >
          <Unlink
            className="mt-0.5 size-3.5 shrink-0 text-status-warning-foreground"
            aria-hidden="true"
          />
          <div className="min-w-0 flex-1 space-y-0.5">
            <p className="leading-snug font-medium text-status-warning-text">
              {copy.unanchoredBanner}
            </p>
            <p className="text-2xs leading-snug text-muted-foreground">{unanchoredReason}</p>
          </div>
        </div>
      ) : null}

      {showForeignWorktree ? (
        <div
          data-inline-chat-banner="foreign-worktree"
          className="flex items-start gap-2 border-t border-border bg-muted px-2.5 py-1.5 text-xs"
        >
          <GitBranch
            className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <div className="flex min-w-0 flex-1 flex-col items-start gap-1.5">
            <p className="leading-snug text-foreground">{copy.foreignWorktreeBanner}</p>
            {canBranchInWorkspace && onBranchInWorkspace ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={isActionBusy}
                onClick={onBranchInWorkspace}
              >
                {isBranching ? (
                  <Loader2
                    className="size-3 animate-spin motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                ) : null}
                {copy.branchInWorkspaceAction}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {showNoApprovalWarning ? (
        <div
          data-inline-chat-banner="no-approval-support"
          className="flex items-start gap-2 border-t border-status-warning-border bg-status-warning-background px-2.5 py-1.5 text-xs"
        >
          <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
            <Badge variant="warning">{copy.noApprovalSupportBadge}</Badge>
            <p className="text-2xs leading-snug text-status-warning-text">
              {copy.noApprovalSupportWarning}
            </p>
          </div>
        </div>
      ) : null}

      {localErrorMessage !== null ? (
        <InlineChatErrorBannerStrip
          message={localErrorMessage}
          closeLabel={copy.close}
          onDismiss={onClearLocalError}
        />
      ) : externalErrorMessage !== null ? (
        onDismissExternalError ? (
          <InlineChatErrorBannerStrip
            message={externalErrorMessage}
            closeLabel={copy.close}
            onDismiss={onDismissExternalError}
          />
        ) : (
          <DismissibleExternalErrorBanner
            key={externalErrorMessage}
            message={externalErrorMessage}
            closeLabel={copy.close}
          />
        )
      ) : null}
    </div>
  )
}
