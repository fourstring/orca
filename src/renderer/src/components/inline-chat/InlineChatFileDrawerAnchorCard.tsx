import { useCallback } from 'react'
import { ExternalLink, Link2, Loader2, Trash2, Unlink } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { InlineChatCopy } from '@/i18n/inline-chat-copy'
import type { Translate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { normalizeInlineChatFileKeyPath } from '@/store/slices/inline-chat/inline-chat-store-keys'
import {
  formatInlineChatAnchorLineRange,
  getHighestPriorityInlineChatLiveState,
  getInlineChatAnchorOriginInfo,
  getInlineChatUnanchoredReasonCopy
} from './inline-chat-thread-tree'
import { pickPreferredInlineChatThreadTitle } from './inline-chat-drawer-thread-selection'
import { InlineChatLiveStateIndicator } from './InlineChatWindowHeaderTreeRow'
import type {
  InlineChatDrawerAnchorItem,
  InlineChatDrawerBusyAction
} from './use-inline-chat-drawer-controller'

const MAX_SNAPSHOT_LINES = 3
const MAX_SNAPSHOT_CHARS = 320

function formatCodeSnapshotPreview(rawText: string): string {
  const normalized = rawText.replace(/\r\n?/g, '\n').trim()
  if (normalized.length === 0) {
    return ''
  }
  const lines = normalized.split('\n')
  const clippedLines = lines.slice(0, MAX_SNAPSHOT_LINES)
  let preview = clippedLines.join('\n')
  if (preview.length > MAX_SNAPSHOT_CHARS) {
    preview = `${preview.slice(0, MAX_SNAPSHOT_CHARS - 1).trimEnd()}\u2026`
  } else if (lines.length > MAX_SNAPSHOT_LINES) {
    preview = `${preview}\n\u2026`
  }
  return preview
}

function preventSelectionLossOnMouseDown(event: React.MouseEvent): void {
  event.preventDefault()
}

export type InlineChatFileDrawerAnchorCardProps = {
  item: InlineChatDrawerAnchorItem
  groupKind: 'anchored' | 'original-deleted' | 'unanchored'
  currentFilePath: string
  isCurrent: boolean
  activeThreadId?: string | null
  canReanchor: boolean
  hasLiveSelection: boolean | null
  busyAction: InlineChatDrawerBusyAction | null
  copy: InlineChatCopy
  t: Translate
  onOpen: (item: InlineChatDrawerAnchorItem) => void
  onReanchor?: (item: InlineChatDrawerAnchorItem) => void
  onDelete?: (item: InlineChatDrawerAnchorItem) => void
}

export function InlineChatFileDrawerAnchorCard({
  item,
  groupKind,
  currentFilePath,
  isCurrent,
  activeThreadId = null,
  canReanchor,
  hasLiveSelection,
  busyAction,
  copy,
  t,
  onOpen,
  onReanchor,
  onDelete
}: InlineChatFileDrawerAnchorCardProps): React.JSX.Element {
  const { anchor } = item
  const origin = getInlineChatAnchorOriginInfo(anchor)
  const rangeLabel = formatInlineChatAnchorLineRange(anchor)
  const liveState = getHighestPriorityInlineChatLiveState(anchor.threads)
  const threadCount = anchor.threads.length
  const threadTitle = pickPreferredInlineChatThreadTitle(
    anchor,
    isCurrent ? activeThreadId : null,
    copy.openAction
  )
  const snapshotPreview = formatCodeSnapshotPreview(anchor.selectedRawText)
  const unanchoredReason =
    groupKind === 'unanchored' ? getInlineChatUnanchoredReasonCopy(anchor.resolution, copy) : null

  const normalizedAnchorPath = normalizeInlineChatFileKeyPath(anchor.anchorFilePath)
  const normalizedCurrentPath = normalizeInlineChatFileKeyPath(currentFilePath)
  const showOriginalPath =
    normalizedAnchorPath.length > 0 && normalizedAnchorPath !== normalizedCurrentPath

  const isAnyBusy = busyAction !== null
  const isReanchoring = busyAction?.kind === 'reanchor' && busyAction.anchorId === anchor.anchorId
  const isDeleting = busyAction?.kind === 'delete' && busyAction.anchorId === anchor.anchorId
  const showReanchorButton = groupKind === 'unanchored' && canReanchor && onReanchor !== undefined
  const disableReanchor = isAnyBusy || hasLiveSelection === false

  const handleOpenClick = useCallback(() => {
    onOpen(item)
  }, [item, onOpen])

  const handleReanchorClick = useCallback(() => {
    onReanchor?.(item)
  }, [item, onReanchor])

  const handleDeleteClick = useCallback(() => {
    onDelete?.(item)
  }, [item, onDelete])

  return (
    <article
      data-slot="inline-chat-drawer-card"
      data-anchor-id={anchor.anchorId}
      data-drawer-group={groupKind}
      data-current={isCurrent ? 'true' : undefined}
      className={cn(
        'rounded-md border border-border p-2.5 transition-colors',
        isCurrent ? 'bg-accent text-accent-foreground' : 'bg-transparent hover:bg-accent/50'
      )}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <InlineChatLiveStateIndicator liveState={liveState} copy={copy} />
        <span className="shrink-0 font-mono text-2xs font-medium text-foreground">
          {rangeLabel}
        </span>

        {origin.kind === 'commit' ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <span
                tabIndex={0}
                className="inline-flex shrink-0 items-center rounded-full bg-muted px-1.5 py-0.5 font-mono text-3xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {copy.fromCommit(origin.shortSha)}
              </span>
            </TooltipTrigger>
            <TooltipContent side="top" sideOffset={4}>
              <span className="block font-mono text-2xs">{origin.fullSha}</span>
              {origin.subject !== null ? (
                <span className="mt-0.5 block max-w-64 truncate text-xs">{origin.subject}</span>
              ) : null}
            </TooltipContent>
          </Tooltip>
        ) : (
          <span className="inline-flex shrink-0 items-center rounded-full bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground">
            {origin.kind === 'folder'
              ? t('wslMove.preview.folderBadge', 'Folder')
              : t('worktree.delete.loss.uncountedShort', 'Uncommitted')}
          </span>
        )}

        <span className="ml-auto shrink-0 text-2xs text-muted-foreground tabular-nums">
          {copy.threadCount(threadCount)}
        </span>
      </div>

      {origin.kind === 'commit' && origin.subject !== null ? (
        <p className="mt-1 truncate text-2xs text-muted-foreground" title={origin.subject}>
          {origin.subject}
        </p>
      ) : null}

      {showOriginalPath ? (
        <p
          className="mt-0.5 truncate font-mono text-2xs text-muted-foreground"
          title={anchor.anchorFilePath}
        >
          {copy.originalPathLabel(anchor.anchorFilePath)}
        </p>
      ) : null}

      {threadTitle !== null ? (
        <p className="mt-1 truncate text-xs font-medium text-foreground" title={threadTitle}>
          {threadTitle}
        </p>
      ) : null}

      {snapshotPreview.length > 0 ? (
        <div className="mt-1.5 rounded-sm border border-border bg-muted/50 px-2 py-1">
          <pre className="line-clamp-3 overflow-hidden font-mono text-2xs leading-relaxed text-foreground whitespace-pre-wrap break-words">
            {snapshotPreview}
          </pre>
        </div>
      ) : null}

      {unanchoredReason !== null ? (
        <div
          data-inline-chat-drawer-reason={
            anchor.resolution.kind === 'unanchored' ? anchor.resolution.reason : undefined
          }
          className="mt-1.5 flex items-start gap-1.5 text-2xs text-status-warning-text"
        >
          <Unlink
            className="mt-0.5 size-3 shrink-0 text-status-warning-foreground"
            aria-hidden="true"
          />
          <span className="min-w-0 leading-snug">{unanchoredReason}</span>
        </div>
      ) : null}

      <div className="mt-2 flex items-center gap-1.5">
        <Button
          type="button"
          variant="secondary"
          size="xs"
          disabled={threadCount === 0}
          data-inline-chat-drawer-action="open"
          onMouseDown={preventSelectionLossOnMouseDown}
          onClick={handleOpenClick}
        >
          <ExternalLink className="size-3" aria-hidden="true" />
          {copy.drawerOpenAction}
        </Button>

        {showReanchorButton ? (
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={disableReanchor}
            data-inline-chat-drawer-action="reanchor"
            onMouseDown={preventSelectionLossOnMouseDown}
            onClick={handleReanchorClick}
          >
            {isReanchoring ? (
              <Loader2
                className="size-3 animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
            ) : (
              <Link2 className="size-3" aria-hidden="true" />
            )}
            {copy.reanchorAction}
          </Button>
        ) : null}

        {onDelete ? (
          <div className="ml-auto shrink-0">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost-inset"
                  size="icon-xs"
                  aria-label={copy.deleteAnchor}
                  disabled={isAnyBusy}
                  data-inline-chat-drawer-action="delete"
                  onMouseDown={preventSelectionLossOnMouseDown}
                  onClick={handleDeleteClick}
                >
                  <span className="inline-flex size-full items-center justify-center text-muted-foreground transition-colors hover:text-destructive">
                    {isDeleting ? (
                      <Loader2
                        className="size-3 animate-spin motion-reduce:animate-none"
                        aria-hidden="true"
                      />
                    ) : (
                      <Trash2 className="size-3" aria-hidden="true" />
                    )}
                  </span>
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top" sideOffset={4}>
                {copy.deleteAnchor}
              </TooltipContent>
            </Tooltip>
          </div>
        ) : null}
      </div>
    </article>
  )
}
