import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { CornerDownRight, GitBranch, Loader2, Pencil, Trash2 } from 'lucide-react'
import type { InlineChatThreadLiveState } from '../../../../shared/inline-chat/inline-chat-types'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { InlineChatCopy } from '@/i18n/inline-chat-copy'
import { cn } from '@/lib/class-names'
import type { InlineChatThreadTreeRow } from './inline-chat-thread-tree'

const VISUAL_DEPTH_INDENT_CLASSES = ['pl-0.5', 'pl-3', 'pl-5.5', 'pl-8', 'pl-10.5'] as const

function getVisualDepthIndentClass(visualDepth: number): string {
  const index = Math.max(0, Math.min(visualDepth, VISUAL_DEPTH_INDENT_CLASSES.length - 1))
  return VISUAL_DEPTH_INDENT_CLASSES[index] ?? 'pl-0.5'
}

export function InlineChatLiveStateIndicator({
  liveState,
  copy
}: {
  liveState: InlineChatThreadLiveState
  copy: InlineChatCopy
}): React.JSX.Element {
  switch (liveState) {
    case 'waiting-approval':
      return (
        <span
          role="img"
          aria-label={copy.state.waitingApproval}
          className="size-2 shrink-0 rounded-full bg-inline-chat-pending-dot"
        />
      )
    case 'working':
      return (
        <Loader2
          aria-label={copy.state.working}
          className="size-3 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none"
        />
      )
    case 'idle':
      return (
        <span
          role="img"
          aria-label={copy.state.idle}
          className="size-2 shrink-0 rounded-full border border-muted-foreground bg-transparent"
        />
      )
  }
}

type InlineChatRenameCancelReason = 'escape' | 'blur' | 'unchanged'

type InlineChatThreadRenameFieldProps = {
  initialTitle: string
  copy: InlineChatCopy
  isSaving: boolean
  errorMessage: string | null
  onClearError: () => void
  onSubmit: (title: string) => void
  onCancel: (reason: InlineChatRenameCancelReason) => void
}

function InlineChatThreadRenameField({
  initialTitle,
  copy,
  isSaving,
  errorMessage,
  onClearError,
  onSubmit,
  onCancel
}: InlineChatThreadRenameFieldProps): React.JSX.Element {
  const [draftTitle, setDraftTitle] = useState(initialTitle)
  const [emptySubmitted, setEmptySubmitted] = useState(false)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const wasSavingRef = useRef(isSaving)
  const errorId = useId()

  useEffect(() => {
    const node = inputRef.current
    if (!node) {
      return
    }
    node.focus()
    node.select()
  }, [])

  // Restore input focus if an async save fails so keyboard retry works immediately.
  useEffect(() => {
    if (wasSavingRef.current && !isSaving && errorMessage !== null) {
      inputRef.current?.focus()
    }
    wasSavingRef.current = isSaving
  }, [errorMessage, isSaving])

  const handleChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      if (isSaving) {
        return
      }
      setDraftTitle(event.target.value)
      if (emptySubmitted) {
        setEmptySubmitted(false)
      }
      if (errorMessage !== null) {
        onClearError()
      }
    },
    [emptySubmitted, errorMessage, isSaving, onClearError]
  )

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        event.nativeEvent.stopImmediatePropagation()
        if (!isSaving) {
          onCancel('escape')
        }
        return
      }
      if (event.key === 'Enter') {
        event.preventDefault()
        event.stopPropagation()
        if (isSaving) {
          return
        }
        const trimmed = draftTitle.trim()
        if (trimmed.length === 0) {
          setEmptySubmitted(true)
          return
        }
        if (trimmed === initialTitle.trim()) {
          onCancel('unchanged')
          return
        }
        onSubmit(trimmed)
      }
    },
    [draftTitle, initialTitle, isSaving, onCancel, onSubmit]
  )

  const handleBlur = useCallback(() => {
    if (!isSaving) {
      onCancel('blur')
    }
  }, [isSaving, onCancel])

  const isInvalid = emptySubmitted || errorMessage !== null

  return (
    <div className="min-w-0 flex-1 py-0.5 pr-1">
      <div className="flex items-center gap-1.5">
        <div className={cn('min-w-0 flex-1', isSaving ? 'opacity-60' : undefined)}>
          <Input
            ref={inputRef}
            density="compact"
            surface="background"
            value={draftTitle}
            placeholder={copy.renamePlaceholder}
            aria-label={copy.renameThread}
            aria-busy={isSaving || undefined}
            aria-invalid={isInvalid || undefined}
            aria-describedby={errorMessage !== null ? errorId : undefined}
            readOnly={isSaving}
            onChange={handleChange}
            onKeyDown={handleKeyDown}
            onBlur={handleBlur}
            className="min-w-0 flex-1"
          />
        </div>
        {isSaving ? (
          <Loader2
            className="size-3 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none"
            aria-hidden="true"
          />
        ) : null}
      </div>
      {errorMessage !== null ? (
        <p id={errorId} role="alert" className="mt-1 px-0.5 text-2xs leading-snug text-destructive">
          {errorMessage}
        </p>
      ) : null}
    </div>
  )
}

export type InlineChatWindowHeaderTreeRowProps = {
  row: InlineChatThreadTreeRow
  copy: InlineChatCopy
  isCurrent: boolean
  isEditing: boolean
  isRenaming: boolean
  isDeleting: boolean
  isAnyBusy: boolean
  renameError: string | null
  canRename: boolean
  canDelete: boolean
  onSelect: (anchorId: string, threadId: string, sessionId: string) => void
  onStartRename: (threadId: string) => void
  onSubmitRename: (threadId: string, title: string) => void
  onCancelRename: () => void
  onClearRenameError: () => void
  onDelete: (threadId: string) => void
}

export function InlineChatWindowHeaderTreeRow({
  row,
  copy,
  isCurrent,
  isEditing,
  isRenaming,
  isDeleting,
  isAnyBusy,
  renameError,
  canRename,
  canDelete,
  onSelect,
  onStartRename,
  onSubmitRename,
  onCancelRename,
  onClearRenameError,
  onDelete
}: InlineChatWindowHeaderTreeRowProps): React.JSX.Element {
  const { anchorId, thread, depth, visualDepth } = row
  const indentClass = getVisualDepthIndentClass(visualDepth)
  const displayTitle = thread.title.trim() || copy.openAction
  const selectButtonRef = useRef<HTMLButtonElement | null>(null)
  const restoreRowFocusRef = useRef(false)

  useEffect(() => {
    if (!isEditing && restoreRowFocusRef.current) {
      restoreRowFocusRef.current = false
      selectButtonRef.current?.focus()
    }
  }, [isEditing])

  const handleSelectClick = useCallback(() => {
    onSelect(anchorId, thread.threadId, thread.sessionId)
  }, [anchorId, onSelect, thread.sessionId, thread.threadId])

  const handleRenameClick = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation()
      onStartRename(thread.threadId)
    },
    [onStartRename, thread.threadId]
  )

  const handleDeleteClick = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation()
      onDelete(thread.threadId)
    },
    [onDelete, thread.threadId]
  )

  const handleRenameSubmit = useCallback(
    (title: string) => {
      onSubmitRename(thread.threadId, title)
    },
    [onSubmitRename, thread.threadId]
  )

  const handleRenameCancel = useCallback(
    (reason: InlineChatRenameCancelReason) => {
      restoreRowFocusRef.current = reason === 'escape' || reason === 'unchanged'
      onCancelRename()
    },
    [onCancelRename]
  )

  const showForkIcon = thread.forkKind !== 'root' || depth > 0
  const showActions = canRename || canDelete
  const isRowBusy = isRenaming || isDeleting

  return (
    <div
      data-slot="inline-chat-thread-row"
      data-thread-id={thread.threadId}
      data-current={isCurrent ? 'true' : undefined}
      className={cn(
        'group relative flex min-h-7 items-center gap-1 rounded-sm py-0.5 pr-1 transition-colors',
        indentClass,
        isCurrent
          ? 'bg-accent text-accent-foreground'
          : 'hover:bg-accent hover:text-accent-foreground'
      )}
    >
      {showForkIcon ? (
        thread.forkKind === 'cross-worktree-branch' ? (
          <GitBranch className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
        ) : (
          <CornerDownRight className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
        )
      ) : null}

      {isEditing ? (
        <InlineChatThreadRenameField
          initialTitle={thread.title}
          copy={copy}
          isSaving={isRenaming}
          errorMessage={renameError}
          onClearError={onClearRenameError}
          onSubmit={handleRenameSubmit}
          onCancel={handleRenameCancel}
        />
      ) : (
        <>
          <button
            ref={selectButtonRef}
            type="button"
            onClick={handleSelectClick}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-sm px-1.5 py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            <InlineChatLiveStateIndicator liveState={thread.liveState} copy={copy} />
            <span className="min-w-0 flex-1 truncate text-xs">{displayTitle}</span>
            <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
              {thread.messageCount}
            </span>
          </button>

          {showActions ? (
            <div
              className={cn(
                'flex shrink-0 items-center gap-0.5 transition-opacity',
                isCurrent || isRowBusy
                  ? 'opacity-100'
                  : 'opacity-0 group-focus-within:opacity-100 group-hover:opacity-100'
              )}
            >
              {canRename ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost-on-accent-inset"
                      size="icon-xs"
                      aria-label={copy.renameThread}
                      disabled={isAnyBusy}
                      onClick={handleRenameClick}
                    >
                      <Pencil className="size-3" aria-hidden="true" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top" sideOffset={4}>
                    {copy.renameThread}
                  </TooltipContent>
                </Tooltip>
              ) : null}

              {canDelete ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost-on-accent-inset"
                      size="icon-xs"
                      aria-label={copy.deleteThread}
                      disabled={isAnyBusy}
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
                    {copy.deleteThread}
                  </TooltipContent>
                </Tooltip>
              ) : null}
            </div>
          ) : null}
        </>
      )}
    </div>
  )
}
