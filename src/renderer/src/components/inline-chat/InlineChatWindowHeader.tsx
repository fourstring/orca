import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
  getInlineChatUnanchoredReasonCopy
} from './inline-chat-thread-tree'
import {
  extractInlineChatActionError,
  formatInlineChatDeleteError,
  isInlineChatDeleteRefusedResult
} from './inline-chat-window-header-errors'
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
  onNewThread: () => void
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

  const [switcherOpen, setSwitcherOpen] = useState(false)
  const [editingThreadId, setEditingThreadId] = useState<string | null>(null)
  const [renameError, setRenameError] = useState<string | null>(null)
  const [localBusyAction, setLocalBusyAction] = useState<InlineChatWindowHeaderBusyAction | null>(
    null
  )
  const [localError, setLocalError] = useState<string | null>(null)
  const [dismissedExternalError, setDismissedExternalError] = useState<string | null>(null)

  const isMountedRef = useRef(true)
  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
    }
  }, [])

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

  const activeBusy = busyAction ?? localBusyAction
  const isAnyBusy = activeBusy !== null

  const visibleExternalError =
    errorMessage && (onDismissError !== undefined || dismissedExternalError !== errorMessage)
      ? errorMessage
      : null
  const activeErrorMessage = localError ?? visibleExternalError

  const unanchoredReason =
    activeAnchor === null ? null : getInlineChatUnanchoredReasonCopy(activeAnchor.resolution, copy)

  const showForeignWorktree = activeThread?.isForeignWorktree === true
  const showNoApprovalWarning =
    (mode === 'thread' && activeThread?.supportsPermissionMode === false) ||
    (mode === 'draft' && draftSupportsPermissionMode === false)

  const originCommitSha = activeAnchor?.originCommitSha?.trim() || null
  const originShortSha = originCommitSha === null ? null : originCommitSha.slice(0, 7)
  const originCommitSubject = activeAnchor?.originCommitSubject?.trim() || null

  const handleSwitcherOpenChange = useCallback((open: boolean) => {
    setSwitcherOpen(open)
    if (!open) {
      setEditingThreadId(null)
      setRenameError(null)
    }
  }, [])

  const handleCancelRename = useCallback(() => {
    setEditingThreadId(null)
    setRenameError(null)
  }, [])

  const handleClearRenameError = useCallback(() => {
    setRenameError(null)
  }, [])

  const handlePopoverEscapeKeyDown = useCallback(
    (event: KeyboardEvent) => {
      if (editingThreadId === null) {
        return
      }
      event.preventDefault()
      const isCurrentlyRenaming =
        activeBusy?.kind === 'rename' && activeBusy.threadId === editingThreadId
      if (!isCurrentlyRenaming) {
        setEditingThreadId(null)
        setRenameError(null)
      }
    },
    [activeBusy, editingThreadId]
  )

  const handleSelectThread = useCallback(
    (anchorId: string, threadId: string, sessionId: string) => {
      setSwitcherOpen(false)
      setEditingThreadId(null)
      setRenameError(null)
      setLocalError(null)
      onSelectThread(anchorId, threadId, sessionId)
    },
    [onSelectThread]
  )

  const handleStartRename = useCallback((threadId: string) => {
    setEditingThreadId(threadId)
    setRenameError(null)
  }, [])

  const runRenameThread = useCallback(
    async (threadId: string, title: string): Promise<void> => {
      if (!onRenameThread || isAnyBusy) {
        return
      }
      setLocalBusyAction({ kind: 'rename', threadId })
      setRenameError(null)
      try {
        await onRenameThread(threadId, title)
        if (isMountedRef.current) {
          setEditingThreadId(null)
          setRenameError(null)
        }
      } catch (error) {
        if (isMountedRef.current) {
          setRenameError(extractInlineChatActionError(error) ?? copy.renameThread)
        }
      } finally {
        if (isMountedRef.current) {
          setLocalBusyAction((current) =>
            current?.kind === 'rename' && current.threadId === threadId ? null : current
          )
        }
      }
    },
    [copy.renameThread, isAnyBusy, onRenameThread]
  )

  const handleSubmitRename = useCallback(
    (threadId: string, title: string) => {
      void runRenameThread(threadId, title)
    },
    [runRenameThread]
  )

  const runDeleteThread = useCallback(
    async (threadId: string): Promise<void> => {
      if (!onDeleteThread || isAnyBusy) {
        return
      }
      setLocalBusyAction({ kind: 'delete', threadId })
      setLocalError(null)
      try {
        const result = await onDeleteThread(threadId)
        if (isMountedRef.current && isInlineChatDeleteRefusedResult(result)) {
          setLocalError(copy.deleteRefused)
          setSwitcherOpen(false)
        }
      } catch (error) {
        if (isMountedRef.current) {
          setLocalError(formatInlineChatDeleteError(error, copy))
          setSwitcherOpen(false)
        }
      } finally {
        if (isMountedRef.current) {
          setLocalBusyAction((current) =>
            current?.kind === 'delete' && current.threadId === threadId ? null : current
          )
        }
      }
    },
    [copy, isAnyBusy, onDeleteThread]
  )

  const handleDeleteThread = useCallback(
    (threadId: string) => {
      void runDeleteThread(threadId)
    },
    [runDeleteThread]
  )

  const runBranchInWorkspace = useCallback(async (): Promise<void> => {
    if (!onBranchInWorkspace || !activeThread || isAnyBusy) {
      return
    }
    const { threadId } = activeThread
    setLocalBusyAction({ kind: 'branch', threadId })
    setLocalError(null)
    try {
      await onBranchInWorkspace(threadId)
    } catch (error) {
      if (isMountedRef.current) {
        setLocalError(extractInlineChatActionError(error) ?? copy.branchInWorkspaceAction)
      }
    } finally {
      if (isMountedRef.current) {
        setLocalBusyAction((current) =>
          current?.kind === 'branch' && current.threadId === threadId ? null : current
        )
      }
    }
  }, [activeThread, copy.branchInWorkspaceAction, isAnyBusy, onBranchInWorkspace])

  const handleBranchInWorkspace = useCallback(() => {
    void runBranchInWorkspace()
  }, [runBranchInWorkspace])

  const handleNewThreadClick = useCallback(() => {
    setSwitcherOpen(false)
    setEditingThreadId(null)
    setRenameError(null)
    setLocalError(null)
    onNewThread()
  }, [onNewThread])

  const handleDismissError = useCallback(() => {
    if (localError !== null) {
      setLocalError(null)
      return
    }
    if (onDismissError) {
      onDismissError()
      return
    }
    if (errorMessage) {
      setDismissedExternalError(errorMessage)
    }
  }, [errorMessage, localError, onDismissError])

  const isBranching =
    activeBusy?.kind === 'branch' &&
    (activeBusy.threadId === undefined || activeBusy.threadId === activeThread?.threadId)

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
            open={switcherOpen}
            editingThreadId={editingThreadId}
            activeBusy={activeBusy}
            isAnyBusy={isAnyBusy}
            renameError={renameError}
            canRename={onRenameThread !== undefined}
            canDelete={onDeleteThread !== undefined}
            onOpenChange={handleSwitcherOpenChange}
            onEscapeKeyDown={handlePopoverEscapeKeyDown}
            onSelectThread={handleSelectThread}
            onStartRename={handleStartRename}
            onSubmitRename={handleSubmitRename}
            onCancelRename={handleCancelRename}
            onClearRenameError={handleClearRenameError}
            onDeleteThread={handleDeleteThread}
          />
        </div>

        {originCommitSha !== null && originShortSha !== null ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <span
                tabIndex={0}
                data-no-drag="true"
                data-inline-chat-origin-commit-pill="true"
                className="inline-flex shrink-0 items-center rounded-full bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {copy.fromCommit(originShortSha)}
              </span>
            </TooltipTrigger>
            <TooltipContent side="top" sideOffset={4}>
              <span className="block font-mono text-2xs">{originCommitSha}</span>
              {originCommitSubject !== null ? (
                <span className="mt-0.5 block max-w-64 truncate text-xs">
                  {originCommitSubject}
                </span>
              ) : null}
            </TooltipContent>
          </Tooltip>
        ) : null}

        <div data-no-drag="true" className="flex shrink-0 items-center gap-0.5">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={copy.newThread}
                onClick={handleNewThreadClick}
              >
                <Plus className="size-3.5" aria-hidden="true" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top" sideOffset={4}>
              {copy.newThread}
            </TooltipContent>
          </Tooltip>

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
        isActionBusy={isAnyBusy}
        showNoApprovalWarning={showNoApprovalWarning}
        errorMessage={activeErrorMessage}
        onBranchInWorkspace={onBranchInWorkspace ? handleBranchInWorkspace : undefined}
        onDismissError={handleDismissError}
      />
    </header>
  )
}
