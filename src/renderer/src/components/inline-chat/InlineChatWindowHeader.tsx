import { useMemo } from 'react'
import { Minus, Plus, X } from 'lucide-react'
import type {
  InlineChatDeleteResult,
  ResolvedInlineAnchor,
  ResolvedInlineChatThread
} from '../../../../shared/inline-chat/inline-chat-types'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { getInlineChatCopy } from '@/i18n/inline-chat-copy'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import {
  buildInlineChatThreadTree,
  getInlineChatAnchorOriginInfo,
  getInlineChatUnanchoredReasonCopy
} from './inline-chat-thread-tree'
import { useInlineChatWindowHeaderActions } from './inline-chat-window-header-actions'
import { InlineChatWindowHeaderBanners } from './InlineChatWindowHeaderBanners'
import {
  InlineChatWindowHeaderSwitcher,
  type InlineChatWindowHeaderBusyAction
} from './InlineChatWindowHeaderSwitcher'

export type { InlineChatWindowHeaderBusyAction }

export type InlineChatWindowHeaderProps = {
  mode: 'thread' | 'draft'
  anchors: readonly ResolvedInlineAnchor[]
  activeAnchor: ResolvedInlineAnchor | null
  activeThread: ResolvedInlineChatThread | null
  draftRangeLabel?: string | null
  draftSupportsPermissionMode?: boolean
  busyAction?: InlineChatWindowHeaderBusyAction | null
  errorMessage?: string | null
  onDismissError?: () => void
  onSelectThread: (anchorId: string, threadId: string, sessionId: string) => void
  onNewThread?: () => void
  onRenameThread?: (threadId: string, title: string) => Promise<void> | void
  onDeleteThread?: (
    threadId: string
  ) => Promise<InlineChatDeleteResult | void> | InlineChatDeleteResult | void
  onBranchInWorkspace?: (threadId: string) => Promise<void> | void
  onMinimize?: () => void
  onClose: () => void
  className?: string
}

export function InlineChatWindowHeader({
  mode,
  anchors,
  activeAnchor,
  activeThread,
  draftRangeLabel = null,
  draftSupportsPermissionMode = true,
  busyAction = null,
  errorMessage = null,
  onDismissError,
  onSelectThread,
  onNewThread,
  onRenameThread,
  onDeleteThread,
  onBranchInWorkspace,
  onMinimize,
  onClose,
  className
}: InlineChatWindowHeaderProps): React.JSX.Element {
  const t = useTranslate()
  const copy = useMemo(() => getInlineChatCopy(t), [t])

  const effectiveAnchors = useMemo(() => {
    if (
      activeAnchor === null ||
      anchors.some((anchor) => anchor.anchorId === activeAnchor.anchorId)
    ) {
      return anchors
    }
    return [activeAnchor, ...anchors]
  }, [activeAnchor, anchors])

  const treeModel = useMemo(() => buildInlineChatThreadTree(effectiveAnchors), [effectiveAnchors])
  const contextKey = `${mode}:${activeAnchor?.anchorId ?? ''}:${activeThread?.threadId ?? ''}`

  const actions = useInlineChatWindowHeaderActions({
    mode,
    contextKey,
    treeModel,
    activeThread,
    busyAction,
    copy,
    onSelectThread,
    onNewThread,
    onRenameThread,
    onDeleteThread,
    onBranchInWorkspace
  })

  const unanchoredReason =
    activeAnchor === null ? null : getInlineChatUnanchoredReasonCopy(activeAnchor.resolution, copy)

  const showForeignWorktree = mode === 'thread' && activeThread?.isForeignWorktree === true
  const showNoApprovalWarning =
    (mode === 'thread' && activeThread?.supportsPermissionMode === false) ||
    (mode === 'draft' && draftSupportsPermissionMode === false)

  const originInfo = activeAnchor === null ? null : getInlineChatAnchorOriginInfo(activeAnchor)
  const originCommit = originInfo?.kind === 'commit' ? originInfo : null

  const isBranching =
    actions.activeBusy?.kind === 'branch' &&
    (actions.activeBusy.threadId === undefined ||
      actions.activeBusy.threadId === activeThread?.threadId)

  const externalError = errorMessage && errorMessage.length > 0 ? errorMessage : null

  return (
    <header
      data-slot="inline-chat-window-header"
      className={cn(
        'shrink-0 border-b border-border bg-card text-card-foreground select-none',
        className
      )}
    >
      <div data-inline-chat-drag-handle="true" className="flex h-9 min-w-0 items-center gap-1 px-2">
        <div className="flex min-w-0 flex-1 items-center gap-1">
          <InlineChatWindowHeaderSwitcher
            mode={mode}
            treeModel={treeModel}
            activeThread={activeThread}
            draftRangeLabel={draftRangeLabel}
            copy={copy}
            t={t}
            open={actions.switcherOpen}
            editingThreadId={actions.effectiveEditingThreadId}
            activeBusy={actions.activeBusy}
            isAnyBusy={actions.isAnyBusy}
            renameError={actions.effectiveRenameError}
            canRename={onRenameThread !== undefined}
            canDelete={onDeleteThread !== undefined}
            onOpenChange={actions.handleSwitcherOpenChange}
            onEscapeKeyDown={actions.handlePopoverEscapeKeyDown}
            onSelectThread={actions.handleSelectThread}
            onStartRename={actions.handleStartRename}
            onSubmitRename={actions.handleSubmitRename}
            onCancelRename={actions.handleCancelRename}
            onClearRenameError={actions.handleClearRenameError}
            onDeleteThread={actions.handleDeleteThread}
          />
        </div>

        {originCommit !== null ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <span
                tabIndex={0}
                data-no-drag="true"
                data-inline-chat-origin-commit-pill="true"
                className="inline-flex shrink-0 items-center rounded-full bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {copy.fromCommit(originCommit.shortSha)}
              </span>
            </TooltipTrigger>
            <TooltipContent side="top" sideOffset={4}>
              <span className="block font-mono text-2xs">{originCommit.fullSha}</span>
              {originCommit.subject !== null ? (
                <span className="mt-0.5 block max-w-64 truncate text-xs">
                  {originCommit.subject}
                </span>
              ) : null}
            </TooltipContent>
          </Tooltip>
        ) : null}

        <div data-no-drag="true" className="flex shrink-0 items-center gap-0.5">
          {onNewThread ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={copy.newThread}
                  onClick={actions.handleNewThreadClick}
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top" sideOffset={4}>
                {copy.newThread}
              </TooltipContent>
            </Tooltip>
          ) : null}

          {onMinimize ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={copy.minimize}
                  onClick={onMinimize}
                >
                  <Minus className="size-3.5" aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top" sideOffset={4}>
                {copy.minimize}
              </TooltipContent>
            </Tooltip>
          ) : null}

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={copy.close}
                onClick={onClose}
              >
                <X className="size-3.5" aria-hidden="true" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top" sideOffset={4}>
              {copy.close}
            </TooltipContent>
          </Tooltip>
        </div>
      </div>

      <InlineChatWindowHeaderBanners
        copy={copy}
        unanchoredReason={unanchoredReason}
        showForeignWorktree={showForeignWorktree}
        canBranchInWorkspace={onBranchInWorkspace !== undefined}
        isBranching={isBranching}
        isActionBusy={actions.isAnyBusy}
        showNoApprovalWarning={showNoApprovalWarning}
        localErrorMessage={actions.localError}
        externalErrorMessage={externalError}
        onBranchInWorkspace={onBranchInWorkspace ? actions.handleBranchInWorkspace : undefined}
        onClearLocalError={actions.clearLocalError}
        onDismissExternalError={onDismissError}
      />
    </header>
  )
}
