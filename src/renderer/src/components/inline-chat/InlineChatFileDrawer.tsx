import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Loader2, MessageSquareText, X } from 'lucide-react'
import type {
  InlineChatDeleteResult,
  InlineChatRepoIdentitySummary
} from '../../../../shared/inline-chat/inline-chat-types'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { getInlineChatCopy } from '@/i18n/inline-chat-copy'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { displayIpcErrorMessage } from '@/runtime/errors/ipc-error'
import type { InlineChatAnchorRect } from '@/store/slices/inline-chat/inline-chat-store-types'
import {
  countInlineChatThreads,
  getHighestPriorityInlineChatLiveStateForAnchors
} from './inline-chat-thread-tree'
import type {
  InlineChatDrawerAnchorItem,
  InlineChatDrawerBusyAction,
  InlineChatDrawerReanchorOutcome
} from './inline-chat-drawer-types'
import { InlineChatFileDrawerBanners, InlineChatFileDrawerBody } from './InlineChatFileDrawerBody'

export type {
  InlineChatDrawerAnchorItem,
  InlineChatDrawerBusyAction,
  InlineChatDrawerReanchorOutcome
}

export type InlineChatFileDrawerProps = {
  anchored: readonly InlineChatDrawerAnchorItem[]
  originalOnlyAnchored?: readonly InlineChatDrawerAnchorItem[]
  unanchored: readonly InlineChatDrawerAnchorItem[]
  currentFilePath: string
  status: 'idle' | 'loading' | 'ready' | 'error'
  isRefreshing?: boolean
  isToggleRefreshing?: boolean
  loadError?: string | null
  unavailableReason?:
    | Extract<InlineChatRepoIdentitySummary, { kind: 'unavailable' }>['reason']
    | null
  showIncludeOtherBranchesToggle?: boolean
  includeOtherBranches: boolean
  hasHiddenNonAncestorUnanchored?: boolean
  renameLookupTimedOut?: boolean
  renameLimitExceeded?: boolean
  isLargeDiffLimited?: boolean
  isUnifiedDiff?: boolean
  /** True when Monaco automatically collapsed a side-by-side preference into inline layout at narrow width. */
  isAutoInlineDiff?: boolean
  /** Keyed owner identity used to remount the popover on tab/file/section switches without carryover. */
  popoverKey?: string
  canReanchor?: boolean
  hasLiveSelection?: boolean | null
  activeAnchorId?: string | null
  activeThreadId?: string | null
  triggerDensity?: 'header' | 'section'
  tooltipSide?: 'top' | 'bottom'
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  actionError?: string | null
  onDismissActionError?: () => void
  busyAction?: InlineChatDrawerBusyAction | null
  onToggleIncludeOtherBranches: (checked: boolean) => void
  onRetry?: () => void
  onOpenAnchor: (item: InlineChatDrawerAnchorItem, anchorRect: InlineChatAnchorRect | null) => void
  onReanchorAnchor?: (
    item: InlineChatDrawerAnchorItem
  ) => Promise<InlineChatDrawerReanchorOutcome | void> | InlineChatDrawerReanchorOutcome | void
  onDeleteAnchor?: (
    item: InlineChatDrawerAnchorItem
  ) => Promise<InlineChatDeleteResult | void> | InlineChatDeleteResult | void
  onSwitchToSideBySide?: () => void
  className?: string
}

const EMPTY_ITEMS: readonly InlineChatDrawerAnchorItem[] = []

function measureTriggerRect(button: HTMLButtonElement | null): InlineChatAnchorRect | null {
  if (!button || !button.isConnected) {
    return null
  }
  const rect = button.getBoundingClientRect()
  if (rect.width === 0 && rect.height === 0) {
    return null
  }
  return { top: rect.top, left: rect.left, width: rect.width, height: rect.height }
}

function preventSelectionLossOnMouseDown(event: React.MouseEvent): void {
  event.preventDefault()
}

export function InlineChatFileDrawer({
  anchored,
  originalOnlyAnchored = EMPTY_ITEMS,
  unanchored,
  currentFilePath,
  status,
  isRefreshing = false,
  isToggleRefreshing = false,
  loadError = null,
  unavailableReason = null,
  showIncludeOtherBranchesToggle = true,
  includeOtherBranches,
  hasHiddenNonAncestorUnanchored = false,
  renameLookupTimedOut = false,
  renameLimitExceeded = false,
  isLargeDiffLimited = false,
  isUnifiedDiff = false,
  isAutoInlineDiff = false,
  popoverKey,
  canReanchor = !isLargeDiffLimited,
  hasLiveSelection = null,
  activeAnchorId = null,
  activeThreadId = null,
  triggerDensity = 'header',
  tooltipSide = 'bottom',
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  actionError = null,
  onDismissActionError,
  busyAction = null,
  onToggleIncludeOtherBranches,
  onRetry,
  onOpenAnchor,
  onReanchorAnchor,
  onDeleteAnchor,
  onSwitchToSideBySide,
  className
}: InlineChatFileDrawerProps): React.JSX.Element {
  const t = useTranslate()
  const copy = useMemo(() => getInlineChatCopy(t), [t])
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const openedByPointerRef = useRef(false)
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen)
  const [tooltipOpen, setTooltipOpen] = useState(false)
  const isOpen = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen
  const liveOpenRef = useRef(isOpen)
  useLayoutEffect(() => {
    liveOpenRef.current = isOpen
  }, [isOpen])
  useLayoutEffect(() => {
    openedByPointerRef.current = false
  }, [popoverKey])

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen) {
        setTooltipOpen(false)
      }
      if (controlledOpen === undefined) {
        setUncontrolledOpen(nextOpen)
      }
      onOpenChange?.(nextOpen)
    },
    [controlledOpen, onOpenChange]
  )

  const allAnchors = useMemo(
    () => [
      ...anchored.map((item) => item.anchor),
      ...originalOnlyAnchored.map((item) => item.anchor),
      ...unanchored.map((item) => item.anchor)
    ],
    [anchored, originalOnlyAnchored, unanchored]
  )
  const totalThreads = useMemo(() => countInlineChatThreads(allAnchors), [allAnchors])
  const aggregateLiveState = useMemo(
    () => getHighestPriorityInlineChatLiveStateForAnchors(allAnchors),
    [allAnchors]
  )
  const showOriginalDeletedGroup = isUnifiedDiff && originalOnlyAnchored.length > 0
  const hasVisibleAnchors = anchored.length > 0 || showOriginalDeletedGroup || unanchored.length > 0

  const handleTriggerPointerDown = useCallback((event: React.PointerEvent<HTMLButtonElement>) => {
    openedByPointerRef.current = Boolean(event.pointerType)
    event.stopPropagation()
  }, [])

  const handleTriggerMouseDown = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    // Preserve live DOM/editor selections (especially Markdown Preview) before the user clicks Re-anchor.
    event.preventDefault()
    event.stopPropagation()
  }, [])

  const handleTriggerClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
  }, [])

  const handleTriggerKeyDown = useCallback((event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'Enter' || event.key === ' ') {
      openedByPointerRef.current = false
      event.stopPropagation()
    }
  }, [])

  const handleOpenItem = useCallback(
    (item: InlineChatDrawerAnchorItem) => {
      if (!liveOpenRef.current) {
        return
      }
      onOpenAnchor(item, measureTriggerRect(triggerRef.current))
    },
    [onOpenAnchor]
  )

  const handleReanchorItem = useCallback(
    (item: InlineChatDrawerAnchorItem) => {
      if (!liveOpenRef.current || isLargeDiffLimited) {
        return
      }
      void onReanchorAnchor?.(item)
    },
    [isLargeDiffLimited, onReanchorAnchor]
  )

  const handleDeleteItem = useCallback(
    (item: InlineChatDrawerAnchorItem) => {
      if (!liveOpenRef.current || isLargeDiffLimited) {
        return
      }
      void onDeleteAnchor?.(item)
    },
    [isLargeDiffLimited, onDeleteAnchor]
  )

  const handleSwitchToSideBySideClick = useCallback(() => {
    if (!liveOpenRef.current) {
      return
    }
    handleOpenChange(false)
    onSwitchToSideBySide?.()
  }, [handleOpenChange, onSwitchToSideBySide])

  const formattedLoadError = loadError ? (displayIpcErrorMessage(loadError, t) ?? loadError) : null
  const unavailableLabel =
    unavailableReason !== null
      ? t(
          'auto.components.workspace.cleanup.candidateRow.gitStatusErrorBlocker',
          'Git status unavailable'
        )
      : null

  const triggerTooltipText =
    totalThreads > 0 ? `${copy.drawerTitle} (${copy.threadCount(totalThreads)})` : copy.drawerTitle

  const showPendingDot = aggregateLiveState === 'waiting-approval'
  const showWorkingSpinner = aggregateLiveState === 'working'
  const showAttentionIndicator =
    !showPendingDot && !showWorkingSpinner && totalThreads === 0 && hasHiddenNonAncestorUnanchored

  return (
    <TooltipProvider>
      <Popover key={popoverKey} open={isOpen} onOpenChange={handleOpenChange}>
        <Tooltip
          open={isOpen ? false : tooltipOpen}
          onOpenChange={(nextOpen) => setTooltipOpen(isOpen ? false : nextOpen)}
        >
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <button
                ref={triggerRef}
                type="button"
                data-slot="inline-chat-drawer-trigger"
                data-inline-chat-drawer-trigger="true"
                data-inline-chat-count={totalThreads}
                data-inline-chat-live-state={aggregateLiveState}
                aria-label={triggerTooltipText}
                onPointerDown={handleTriggerPointerDown}
                onMouseDown={handleTriggerMouseDown}
                onClick={handleTriggerClick}
                onKeyDown={handleTriggerKeyDown}
                className={cn(
                  'relative inline-flex shrink-0 items-center justify-center gap-1 rounded transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  triggerDensity === 'section' ? 'px-1 py-0.5 text-2xs' : 'h-6 px-1.5 text-xs',
                  isOpen
                    ? 'bg-accent text-foreground'
                    : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                  className
                )}
              >
                <MessageSquareText className="size-3.5 shrink-0" aria-hidden="true" />
                {totalThreads > 0 ? (
                  <span className="font-medium leading-none tabular-nums">{totalThreads}</span>
                ) : null}
                {showPendingDot ? (
                  <span
                    aria-label={copy.state.waitingApproval}
                    className="size-1.5 shrink-0 rounded-full bg-inline-chat-pending-dot"
                  />
                ) : showWorkingSpinner ? (
                  <Loader2
                    aria-label={copy.state.working}
                    className="size-2.5 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none"
                  />
                ) : showAttentionIndicator ? (
                  <span
                    aria-hidden="true"
                    className="size-1.5 shrink-0 rounded-full bg-muted-foreground/60"
                  />
                ) : null}
              </button>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent side={tooltipSide} sideOffset={4}>
            {triggerTooltipText}
          </TooltipContent>
        </Tooltip>

        <PopoverContent
          align="end"
          side="bottom"
          sideOffset={6}
          collisionPadding={8}
          wheelScroll
          data-slot="inline-chat-file-drawer"
          data-inline-chat-file-drawer="true"
          onClick={(event) => event.stopPropagation()}
          data-inline-chat-nested-overlay="true"
          className="w-96 max-w-[calc(100vw-1rem)]"
          onOpenAutoFocus={(event) => {
            if (openedByPointerRef.current) {
              event.preventDefault()
            }
          }}
          onCloseAutoFocus={(event) => {
            if (openedByPointerRef.current) {
              event.preventDefault()
            }
          }}
        >
          <div
            className={cn(
              'flex max-h-[min(72vh,520px)] flex-col',
              !isOpen && 'pointer-events-none'
            )}
          >
            <div className="flex items-center gap-2 border-b border-border px-3 py-2">
              <span className="text-xs font-semibold text-foreground">{copy.drawerTitle}</span>
              {totalThreads > 0 ? (
                <span className="inline-flex shrink-0 items-center rounded-full bg-muted px-1.5 py-0.5 text-2xs font-medium text-muted-foreground tabular-nums">
                  {copy.threadCount(totalThreads)}
                </span>
              ) : null}
              {isRefreshing ? (
                <Loader2
                  aria-label={t('auto.components.editor.EditorContent.b2735221f5', 'Loading...')}
                  className="size-3 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none"
                />
              ) : null}
              <div className="ml-auto flex shrink-0 items-center gap-0.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={copy.close}
                  onMouseDown={preventSelectionLossOnMouseDown}
                  onClick={() => handleOpenChange(false)}
                >
                  <X className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
            </div>

            <InlineChatFileDrawerBanners
              status={status}
              isLargeDiffLimited={isLargeDiffLimited}
              renameLookupTimedOut={renameLookupTimedOut}
              renameLimitExceeded={renameLimitExceeded}
              unavailableLabel={unavailableLabel}
              actionError={actionError}
              formattedLoadError={formattedLoadError}
              copy={copy}
              t={t}
              onRetry={onRetry}
              onDismissActionError={onDismissActionError}
            />

            <div className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto p-3">
              <InlineChatFileDrawerBody
                status={status}
                isToggleRefreshing={isToggleRefreshing}
                formattedLoadError={formattedLoadError}
                anchored={anchored}
                originalOnlyAnchored={originalOnlyAnchored}
                unanchored={unanchored}
                showOriginalDeletedGroup={showOriginalDeletedGroup}
                isAutoInlineDiff={isAutoInlineDiff}
                hasVisibleAnchors={hasVisibleAnchors}
                totalAnchorCount={allAnchors.length}
                currentFilePath={currentFilePath}
                activeAnchorId={activeAnchorId}
                activeThreadId={activeThreadId}
                showIncludeOtherBranchesToggle={showIncludeOtherBranchesToggle}
                includeOtherBranches={includeOtherBranches}
                hasHiddenNonAncestorUnanchored={hasHiddenNonAncestorUnanchored}
                canReanchor={canReanchor && !isLargeDiffLimited}
                hasLiveSelection={hasLiveSelection}
                busyAction={busyAction}
                copy={copy}
                t={t}
                onRetry={onRetry}
                onToggleIncludeOtherBranches={onToggleIncludeOtherBranches}
                onOpenItem={handleOpenItem}
                onReanchorItem={
                  onReanchorAnchor && !isLargeDiffLimited ? handleReanchorItem : undefined
                }
                onDeleteItem={onDeleteAnchor && !isLargeDiffLimited ? handleDeleteItem : undefined}
                onSwitchToSideBySide={
                  !isAutoInlineDiff && onSwitchToSideBySide
                    ? handleSwitchToSideBySideClick
                    : undefined
                }
              />
            </div>
          </div>
        </PopoverContent>
      </Popover>
    </TooltipProvider>
  )
}
