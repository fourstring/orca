import { ChevronDown } from 'lucide-react'
import type { ResolvedInlineChatThread } from '../../../../shared/inline-chat/inline-chat-types'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import type { InlineChatCopy } from '@/i18n/inline-chat-copy'
import type { Translate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import type {
  InlineChatAnchorOriginInfo,
  InlineChatThreadTreeModel
} from './inline-chat-thread-tree'
import {
  InlineChatLiveStateIndicator,
  InlineChatWindowHeaderTreeRow
} from './InlineChatWindowHeaderTreeRow'

export type InlineChatWindowHeaderBusyAction = {
  kind: 'rename' | 'delete' | 'branch'
  threadId?: string
}

function formatGroupOriginLabel(
  origin: InlineChatAnchorOriginInfo,
  copy: InlineChatCopy,
  t: Translate
): string {
  switch (origin.kind) {
    case 'commit':
      return copy.fromCommit(origin.shortSha)
    case 'uncommitted':
      return t('worktree.delete.loss.uncountedShort', 'Uncommitted')
    case 'folder':
      return t('wslMove.preview.folderBadge', 'Folder')
  }
}

export type InlineChatWindowHeaderSwitcherProps = {
  mode: 'thread' | 'draft'
  treeModel: InlineChatThreadTreeModel
  activeThread: ResolvedInlineChatThread | null
  draftRangeLabel: string | null
  copy: InlineChatCopy
  t: Translate
  open: boolean
  editingThreadId: string | null
  activeBusy: InlineChatWindowHeaderBusyAction | null
  isAnyBusy: boolean
  renameError: string | null
  canRename: boolean
  canDelete: boolean
  onOpenChange: (open: boolean) => void
  onEscapeKeyDown: (event: KeyboardEvent) => void
  onSelectThread: (anchorId: string, threadId: string, sessionId: string) => void
  onStartRename: (threadId: string) => void
  onSubmitRename: (threadId: string, title: string) => void
  onCancelRename: () => void
  onClearRenameError: () => void
  onDeleteThread: (threadId: string) => void
}

export function InlineChatWindowHeaderSwitcher({
  mode,
  treeModel,
  activeThread,
  draftRangeLabel,
  copy,
  t,
  open,
  editingThreadId,
  activeBusy,
  isAnyBusy,
  renameError,
  canRename,
  canDelete,
  onOpenChange,
  onEscapeKeyDown,
  onSelectThread,
  onStartRename,
  onSubmitRename,
  onCancelRename,
  onClearRenameError,
  onDeleteThread
}: InlineChatWindowHeaderSwitcherProps): React.JSX.Element {
  const triggerLiveState =
    mode === 'thread' && activeThread !== null
      ? activeThread.liveState
      : treeModel.totalThreads > 0
        ? treeModel.aggregateLiveState
        : 'idle'

  const triggerTitle =
    mode === 'draft' ? copy.newThread : activeThread?.title.trim() || copy.openAction

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-no-drag="true"
          data-inline-chat-switcher-trigger="true"
          className="min-w-0 max-w-full justify-start"
        >
          <InlineChatLiveStateIndicator liveState={triggerLiveState} copy={copy} />
          <span className="min-w-0 truncate">{triggerTitle}</span>
          {mode === 'draft' && draftRangeLabel ? (
            <span className="shrink-0 font-mono text-2xs font-normal text-muted-foreground">
              {draftRangeLabel}
            </span>
          ) : null}
          {treeModel.totalThreads > 1 ? (
            <span
              aria-label={copy.threadCount(treeModel.totalThreads)}
              className="inline-flex shrink-0 items-center rounded-full bg-muted px-1.5 text-2xs font-medium text-muted-foreground tabular-nums"
            >
              {treeModel.totalThreads}
            </span>
          ) : null}
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        </Button>
      </PopoverTrigger>

      <PopoverContent
        align="start"
        sideOffset={4}
        wheelScroll
        className="w-75"
        data-inline-chat-nested-overlay="true"
        onEscapeKeyDown={onEscapeKeyDown}
      >
        <div className="p-1">
          <div className="scrollbar-sleek max-h-70 overflow-y-auto">
            {treeModel.totalThreads === 0 ? (
              <p className="px-2.5 py-4 text-center text-xs text-muted-foreground">
                {copy.noThreads}
              </p>
            ) : (
              treeModel.groups.map((group) => (
                <div
                  key={group.anchor.anchorId}
                  className="not-first:mt-1 not-first:border-t not-first:border-border not-first:pt-1"
                >
                  {treeModel.showGroupHeaders ? (
                    <div className="flex items-center justify-between gap-2 px-2 py-1 text-2xs font-medium text-muted-foreground">
                      <span className="shrink-0 font-mono">{group.rangeLabel}</span>
                      <span
                        className={cn(
                          'min-w-0 truncate',
                          group.origin.kind === 'commit' ? 'font-mono' : undefined
                        )}
                      >
                        {formatGroupOriginLabel(group.origin, copy, t)}
                      </span>
                    </div>
                  ) : null}
                  <div className="space-y-0.5">
                    {group.rows.map((row) => {
                      const isCurrent =
                        mode === 'thread' && activeThread?.threadId === row.thread.threadId
                      const isEditing = editingThreadId === row.thread.threadId
                      const isRenamingRow =
                        activeBusy?.kind === 'rename' && activeBusy.threadId === row.thread.threadId
                      const isDeletingRow =
                        activeBusy?.kind === 'delete' && activeBusy.threadId === row.thread.threadId
                      return (
                        <InlineChatWindowHeaderTreeRow
                          key={row.thread.threadId}
                          row={row}
                          copy={copy}
                          isCurrent={isCurrent}
                          isEditing={isEditing}
                          isRenaming={isRenamingRow}
                          isDeleting={isDeletingRow}
                          isAnyBusy={isAnyBusy}
                          renameError={isEditing ? renameError : null}
                          canRename={canRename}
                          canDelete={canDelete}
                          onSelect={onSelectThread}
                          onStartRename={onStartRename}
                          onSubmitRename={onSubmitRename}
                          onCancelRename={onCancelRename}
                          onClearRenameError={onClearRenameError}
                          onDelete={onDeleteThread}
                        />
                      )
                    })}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}
