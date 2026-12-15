import { useId } from 'react'
import { AlertCircle, AlertTriangle, Columns2, Loader2, RefreshCw, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import type { InlineChatCopy } from '@/i18n/inline-chat-copy'
import type { Translate } from '@/i18n/use-translate'
import type {
  InlineChatDrawerAnchorItem,
  InlineChatDrawerBusyAction
} from './inline-chat-drawer-types'
import { InlineChatFileDrawerAnchorCard } from './InlineChatFileDrawerAnchorCard'

function preventSelectionLossOnMouseDown(event: React.MouseEvent): void {
  event.preventDefault()
}

export type InlineChatFileDrawerBodyProps = {
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly isToggleRefreshing?: boolean
  readonly formattedLoadError: string | null
  readonly anchored: readonly InlineChatDrawerAnchorItem[]
  readonly originalOnlyAnchored: readonly InlineChatDrawerAnchorItem[]
  readonly unanchored: readonly InlineChatDrawerAnchorItem[]
  readonly showOriginalDeletedGroup: boolean
  readonly isAutoInlineDiff?: boolean
  readonly hasVisibleAnchors: boolean
  readonly totalAnchorCount: number
  readonly currentFilePath: string
  readonly activeAnchorId: string | null
  readonly activeThreadId?: string | null
  readonly showIncludeOtherBranchesToggle: boolean
  readonly includeOtherBranches: boolean
  readonly hasHiddenNonAncestorUnanchored: boolean
  readonly canReanchor: boolean
  readonly hasLiveSelection: boolean | null
  readonly busyAction: InlineChatDrawerBusyAction | null
  readonly copy: InlineChatCopy
  readonly t: Translate
  readonly onRetry?: () => void
  readonly onToggleIncludeOtherBranches: (checked: boolean) => void
  readonly onOpenItem: (item: InlineChatDrawerAnchorItem) => void
  readonly onReanchorItem?: (item: InlineChatDrawerAnchorItem) => void
  readonly onDeleteItem?: (item: InlineChatDrawerAnchorItem) => void
  readonly onSwitchToSideBySide?: () => void
}

type DrawerBannersProps = Pick<
  InlineChatFileDrawerBodyProps,
  'copy' | 't' | 'status' | 'formattedLoadError' | 'onRetry'
> & {
  readonly isLargeDiffLimited: boolean
  readonly renameLookupTimedOut: boolean
  readonly renameLimitExceeded: boolean
  readonly unavailableLabel: string | null
  readonly actionError: string | null
  readonly onDismissActionError?: () => void
}

export function InlineChatFileDrawerBanners(props: DrawerBannersProps): React.JSX.Element {
  const { copy, t, unavailableLabel, actionError, onRetry, onDismissActionError } = props
  const warnings = [
    ['large-diff', props.isLargeDiffLimited, copy.largeDiffDisabled],
    ['rename-timeout', props.renameLookupTimedOut, copy.renameLookupTimedOut],
    ['rename-limit', props.renameLimitExceeded, copy.renameLimitExceeded]
  ] as const
  const retry = (withIcon: boolean) =>
    onRetry ? (
      <Button
        type="button"
        variant="outline"
        size="xs"
        onMouseDown={preventSelectionLossOnMouseDown}
        onClick={onRetry}
      >
        {withIcon && <RefreshCw className="size-3" aria-hidden="true" />}
        {t('auto.components.editor.EditorContent.2a512bb46a', 'Retry')}
      </Button>
    ) : null
  return (
    <>
      {warnings.map(([key, show, message]) =>
        show ? (
          <div
            key={key}
            data-inline-chat-drawer-banner={key}
            className="flex items-start gap-2 border-b border-status-warning-border bg-status-warning-background px-3 py-2 text-2xs text-status-warning-text"
          >
            <AlertTriangle
              className="mt-0.5 size-3.5 shrink-0 text-status-warning-foreground"
              aria-hidden="true"
            />
            <p className="min-w-0 flex-1 leading-snug">{message}</p>
          </div>
        ) : null
      )}
      {unavailableLabel !== null ? (
        <div
          data-inline-chat-drawer-banner="repo-unavailable"
          className="flex items-center gap-2 border-b border-border bg-muted px-3 py-2 text-2xs text-muted-foreground"
        >
          <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 leading-snug">{unavailableLabel}</span>
          {retry(true)}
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
      {props.status === 'ready' && props.formattedLoadError !== null ? (
        <div
          role="alert"
          data-inline-chat-drawer-banner="refresh-error"
          className="flex items-center gap-2 border-b border-destructive/30 bg-destructive/10 px-3 py-2 text-2xs text-destructive"
        >
          <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{props.formattedLoadError}</span>
          {retry(false)}
        </div>
      ) : null}
    </>
  )
}

export function InlineChatFileDrawerBody({
  status,
  isToggleRefreshing = false,
  formattedLoadError,
  anchored,
  originalOnlyAnchored,
  unanchored,
  showOriginalDeletedGroup,
  isAutoInlineDiff = false,
  hasVisibleAnchors,
  totalAnchorCount,
  currentFilePath,
  activeAnchorId,
  activeThreadId = null,
  showIncludeOtherBranchesToggle,
  includeOtherBranches,
  hasHiddenNonAncestorUnanchored,
  canReanchor,
  hasLiveSelection,
  busyAction,
  copy,
  t,
  onRetry,
  onToggleIncludeOtherBranches,
  onOpenItem,
  onReanchorItem,
  onDeleteItem,
  onSwitchToSideBySide
}: InlineChatFileDrawerBodyProps): React.JSX.Element {
  const toggleId = useId()

  if (status === 'loading') {
    return (
      <div className="space-y-3">
        {isToggleRefreshing && showIncludeOtherBranchesToggle ? (
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
              {copy.unanchoredGroup}
            </h3>
            <label
              htmlFor={toggleId}
              onMouseDown={preventSelectionLossOnMouseDown}
              className="inline-flex cursor-pointer items-center gap-1.5 text-2xs text-muted-foreground select-none"
            >
              <span>{copy.includeOtherBranchesToggle}</span>
              <Switch
                id={toggleId}
                size="compact"
                checked={includeOtherBranches}
                onCheckedChange={onToggleIncludeOtherBranches}
                data-inline-chat-include-other-branches="true"
              />
            </label>
          </div>
        ) : null}
        <div
          data-inline-chat-drawer-state="loading"
          className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground"
        >
          <Loader2
            className="size-3.5 animate-spin motion-reduce:animate-none"
            aria-hidden="true"
          />
          <span>{t('auto.components.editor.EditorContent.b2735221f5', 'Loading...')}</span>
        </div>
      </div>
    )
  }

  if (status === 'error') {
    return (
      <div
        role="alert"
        data-inline-chat-drawer-state="error"
        className="flex flex-col items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive"
      >
        <div className="flex items-start gap-2">
          <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <p className="min-w-0 leading-snug">
            {formattedLoadError ??
              t(
                'auto.components.workspace.cleanup.candidateRow.gitStatusErrorBlocker',
                'Git status unavailable'
              )}
          </p>
        </div>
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
    )
  }

  const cardProps = (item: InlineChatDrawerAnchorItem) => ({
    item,
    currentFilePath,
    busyAction,
    copy,
    t,
    isCurrent: activeAnchorId === item.anchor.anchorId,
    activeThreadId: activeAnchorId === item.anchor.anchorId ? activeThreadId : null,
    onOpen: onOpenItem,
    onDelete: onDeleteItem
  })
  return (
    <div className="space-y-3">
      {anchored.length > 0 ? (
        <section
          aria-label={copy.anchoredGroup}
          data-inline-chat-drawer-section="anchored"
          className="space-y-1.5"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
              {copy.anchoredGroup}
            </h3>
            <span className="text-2xs text-muted-foreground tabular-nums">{anchored.length}</span>
          </div>
          <div className="space-y-1.5">
            {anchored.map((item) => (
              <InlineChatFileDrawerAnchorCard
                key={item.anchor.anchorId}
                {...cardProps(item)}
                groupKind="anchored"
                canReanchor={false}
                hasLiveSelection={null}
              />
            ))}
          </div>
        </section>
      ) : null}

      {showOriginalDeletedGroup ? (
        <section
          aria-label={copy.originalDeletedGroup}
          data-inline-chat-drawer-section="original-deleted"
          className="space-y-1.5"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
              {copy.originalDeletedGroup}
            </h3>
            <span className="text-2xs text-muted-foreground tabular-nums">
              {originalOnlyAnchored.length}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-2xs text-muted-foreground">
            <span className="min-w-0 leading-snug">
              {isAutoInlineDiff
                ? t(
                    'inlineChat.widenForSideBySideHint',
                    'Widen this pane to view inline highlights in side-by-side diff'
                  )
                : copy.switchToSideBySideHint}
            </span>
            {!isAutoInlineDiff && onSwitchToSideBySide ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="shrink-0"
                onMouseDown={preventSelectionLossOnMouseDown}
                onClick={onSwitchToSideBySide}
              >
                <Columns2 className="size-3" aria-hidden="true" />
                {t(
                  'auto.components.editor.EditorPanelHeader.e836faacfa',
                  'Switch to side-by-side diff'
                )}
              </Button>
            ) : null}
          </div>
          <div className="space-y-1.5">
            {originalOnlyAnchored.map((item) => (
              <InlineChatFileDrawerAnchorCard
                key={item.anchor.anchorId}
                {...cardProps(item)}
                groupKind="original-deleted"
                canReanchor={false}
                hasLiveSelection={null}
              />
            ))}
          </div>
        </section>
      ) : null}

      {unanchored.length > 0 || showIncludeOtherBranchesToggle || hasHiddenNonAncestorUnanchored ? (
        <section
          aria-label={copy.unanchoredGroup}
          data-inline-chat-drawer-section="unanchored"
          className="space-y-1.5"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <h3 className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                {copy.unanchoredGroup}
              </h3>
              {unanchored.length > 0 ? (
                <span className="text-2xs text-muted-foreground tabular-nums">
                  {unanchored.length}
                </span>
              ) : null}
            </div>

            {showIncludeOtherBranchesToggle ? (
              <label
                htmlFor={toggleId}
                onMouseDown={preventSelectionLossOnMouseDown}
                className="inline-flex cursor-pointer items-center gap-1.5 text-2xs text-muted-foreground select-none"
              >
                <span>{copy.includeOtherBranchesToggle}</span>
                <Switch
                  id={toggleId}
                  size="compact"
                  checked={includeOtherBranches}
                  onCheckedChange={onToggleIncludeOtherBranches}
                  data-inline-chat-include-other-branches="true"
                />
              </label>
            ) : null}
          </div>

          {unanchored.length > 0 && canReanchor && hasLiveSelection === false ? (
            <p
              data-inline-chat-reanchor-hint="true"
              className="rounded-sm bg-muted/50 px-2 py-1 text-2xs leading-snug text-muted-foreground"
            >
              {copy.reanchorNoSelectionHint}
            </p>
          ) : null}

          {unanchored.length > 0 ? (
            <div className="space-y-1.5">
              {unanchored.map((item) => (
                <InlineChatFileDrawerAnchorCard
                  key={item.anchor.anchorId}
                  {...cardProps(item)}
                  groupKind="unanchored"
                  canReanchor={canReanchor}
                  hasLiveSelection={hasLiveSelection}
                  onReanchor={onReanchorItem}
                />
              ))}
            </div>
          ) : null}
        </section>
      ) : null}

      {!hasVisibleAnchors && totalAnchorCount === 0 ? (
        <p
          data-inline-chat-drawer-state="empty"
          className="py-4 text-center text-xs text-muted-foreground"
        >
          {copy.noThreads}
        </p>
      ) : null}
    </div>
  )
}
