import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { readEffectiveDraftTextForOpenFile } from '@/components/editor/diff/monaco-view/diff-viewer-inline-chat-state'
import type {
  DiffContent,
  FileContent
} from '@/components/editor/loading/editor-panel-content-types'
import type { MarkdownRenderState } from '@/components/editor/markdown/render-mode/markdown-render-mode'
import { useAppStore } from '@/store/index'
import type { MarkdownViewMode, OpenFile } from '@/store/slices/editor/types/open-file'
import {
  resolveEditorPanelInlineChatDrawerTarget,
  type InlineChatDrawerBaselineKeyCache,
  type InlineChatDrawerDraftLimitCache
} from './inline-chat-file-drawer-targets'
import { selectEffectiveDiffModifiedContent } from './inline-chat-drawer-diff-limit'
import {
  lookupRenderedDiffLimitState,
  subscribeRenderedDiffLimit
} from './inline-chat-diff-limit-registry'
import type { InlineChatRevealAnchorHandler } from './inline-chat-reveal-contract'
import type { InlineChatDrawerControllerParams } from './inline-chat-drawer-types'
import { InlineChatFileDrawer } from './InlineChatFileDrawer'
import { useInlineChatDrawerController } from './use-inline-chat-drawer-controller'
import { useInlineChatProjectionSource } from './use-inline-chat-floating-projection'

const DIFF_LIMIT_DRAFT_SETTLE_MS = 150

export type InlineChatSectionDrawerProps = InlineChatDrawerControllerParams & {
  onSwitchToSideBySide?: () => void
  triggerDensity?: 'header' | 'section'
  tooltipSide?: 'top' | 'bottom'
  className?: string
}

function InlineChatSectionDrawerConnected({
  onSwitchToSideBySide,
  triggerDensity = 'section',
  tooltipSide = 'bottom',
  className,
  ...controllerParams
}: InlineChatSectionDrawerProps): React.JSX.Element | null {
  const controller = useInlineChatDrawerController(controllerParams)
  useInlineChatProjectionSource(controllerParams)
  if (!controller.supported) {
    return null
  }
  return (
    <InlineChatFileDrawer
      popoverKey={controller.ownerKey}
      anchored={controller.anchored}
      originalOnlyAnchored={controller.originalOnlyAnchored}
      unanchored={controller.unanchored}
      currentFilePath={controller.currentFilePath}
      status={controller.status}
      isRefreshing={controller.isRefreshing}
      isToggleRefreshing={controller.isToggleRefreshing}
      loadError={controller.loadError}
      unavailableReason={controller.unavailableReason}
      showIncludeOtherBranchesToggle={controller.showIncludeOtherBranchesToggle}
      includeOtherBranches={controller.includeOtherBranches}
      hasHiddenNonAncestorUnanchored={controller.hasHiddenNonAncestorUnanchored}
      renameLookupTimedOut={controller.renameLookupTimedOut}
      renameLimitExceeded={controller.renameLimitExceeded}
      isLargeDiffLimited={controller.isLargeDiffLimited}
      isUnifiedDiff={controller.isUnifiedDiff}
      isAutoInlineDiff={controller.isAutoInlineDiff}
      canReanchor={controller.canReanchor}
      hasLiveSelection={controller.hasLiveSelection}
      activeAnchorId={controller.activeAnchorId}
      activeThreadId={controller.activeThreadId}
      triggerDensity={triggerDensity}
      tooltipSide={tooltipSide}
      open={controller.open}
      onOpenChange={controller.setOpen}
      actionError={controller.actionError}
      onDismissActionError={controller.clearActionError}
      busyAction={controller.busyAction}
      onToggleIncludeOtherBranches={controller.handleToggleIncludeOtherBranches}
      onRetry={controller.handleRetry}
      onOpenAnchor={controller.handleOpenAnchor}
      onReanchorAnchor={controller.canReanchor ? controller.handleReanchorAnchor : undefined}
      onDeleteAnchor={controller.canDelete ? controller.handleDeleteAnchor : undefined}
      onSwitchToSideBySide={controller.isAutoInlineDiff ? undefined : onSwitchToSideBySide}
      className={className}
    />
  )
}

/**
 * Reusable connected per-section drawer for CombinedDiff headers (T4.1), PR diffs, and
 * `EditorPanelHeader`. Immediately unmounts the Radix portal when `enabled === false` so hidden
 * workspaces or inactive panes cannot leak a floating drawer or accept clicks during exit animations.
 */
export function InlineChatSectionDrawer(
  props: InlineChatSectionDrawerProps
): React.JSX.Element | null {
  if (props.enabled === false) {
    return null
  }
  return <InlineChatSectionDrawerConnected {...props} />
}

export type EditorPanelInlineChatContext = {
  readonly isVisible?: boolean
  readonly isChangesMode?: boolean
  readonly mdViewMode?: MarkdownViewMode
  readonly markdownRenderMode?: MarkdownRenderState['renderMode'] | null
  readonly hasCustomEditor?: boolean
  readonly fileContent?: FileContent
  readonly diffContent?: DiffContent
  readonly onRevealAnchor?: InlineChatRevealAnchorHandler
}

export type EditorPanelInlineChatDrawerProps = {
  activeFile: OpenFile
  viewStateId: string
  isSingleDiff: boolean
  isDiffSurface: boolean
  isMarkdown: boolean
  sideBySide: boolean
  onToggleSideBySide?: () => void
  context?: EditorPanelInlineChatContext
}

/** Connected file-header drawer mounted in `EditorPanelHeader`. */
export function EditorPanelInlineChatDrawer({
  activeFile,
  viewStateId,
  isSingleDiff,
  isDiffSurface,
  isMarkdown,
  sideBySide,
  onToggleSideBySide,
  context
}: EditorPanelInlineChatDrawerProps): React.JSX.Element | null {
  const isVisible = context?.isVisible ?? true
  const isChangesMode = context?.isChangesMode ?? (isDiffSurface && !isSingleDiff)
  const mdViewMode = context?.mdViewMode
  const markdownRenderMode = context?.markdownRenderMode
  const hasCustomEditor = context?.hasCustomEditor ?? false
  const fileContent = context?.fileContent
  const diffContent = context?.diffContent
  const onRevealAnchor = context?.onRevealAnchor

  // Component-scoped memoization caches (released on unmount; zero global retention of large strings).
  const [drawerCaches] = useState<{
    readonly baseline: InlineChatDrawerBaselineKeyCache
    readonly draftLimit: InlineChatDrawerDraftLimitCache
  }>(() => ({ baseline: {}, draftLimit: { utf8LimitCache: {} } }))
  const [settledDraftScan, setSettledDraftScan] = useState<{
    readonly fileId: string
    readonly text: string
  } | null>(null)

  const gitStatusEntries = useAppStore((s) => s.gitStatusByWorktree[activeFile.worktreeId])
  const gitStatusHead = useAppStore((s) => s.gitStatusHeadByWorktree[activeFile.worktreeId])
  const gitBranchCompareSummary = useAppStore(
    (s) => s.gitBranchCompareSummaryByWorktree[activeFile.worktreeId]
  )
  const effectiveDraftText = useAppStore((s) => readEffectiveDraftTextForOpenFile(s, activeFile))
  const subscribeDiffLimit = useCallback(
    (listener: () => void) =>
      isDiffSurface ? subscribeRenderedDiffLimit(activeFile.id, listener) : () => {},
    [activeFile.id, isDiffSurface]
  )
  const writableDiffLiveText =
    activeFile.mode === 'diff' && activeFile.diffSource !== 'unstaged'
      ? undefined
      : effectiveDraftText
  const effectiveDiffModified =
    isDiffSurface && diffContent?.kind === 'text'
      ? selectEffectiveDiffModifiedContent(
          activeFile,
          isChangesMode,
          diffContent,
          fileContent,
          writableDiffLiveText
        )
      : null
  const viewerDiffLimitState = useSyncExternalStore(subscribeDiffLimit, () =>
    isDiffSurface && diffContent?.kind === 'text' && effectiveDiffModified !== null
      ? lookupRenderedDiffLimitState({
          fileId: activeFile.id,
          viewStateId,
          originalContent: diffContent.originalContent,
          modifiedContent: effectiveDiffModified
        })
      : null
  )
  const openFiles = useAppStore((s) => s.openFiles)
  const repos = useAppStore((s) => s.repos)
  const worktreesByRepo = useAppStore((s) => s.worktreesByRepo)
  const detectedWorktreesByRepo = useAppStore((s) => s.detectedWorktreesByRepo)
  const projectGroups = useAppStore((s) => s.projectGroups)
  const folderWorkspaces = useAppStore((s) => s.folderWorkspaces)
  const editorBufferIdOf = useAppStore((s) => s.editorBufferIdOf)
  const editorBufferViews = useAppStore((s) => s.editorBufferViews)
  const capabilitiesByHost = useAppStore((s) => s.inlineChatCapabilitiesByHost)

  const target = useMemo(() => {
    const settledDraftScanText =
      settledDraftScan !== null && settledDraftScan.fileId === activeFile.id
        ? settledDraftScan.text
        : undefined
    const baseState = useAppStore.getState()
    const state = {
      ...baseState,
      gitStatusHeadByWorktree:
        gitStatusHead !== undefined
          ? { ...baseState.gitStatusHeadByWorktree, [activeFile.worktreeId]: gitStatusHead }
          : baseState.gitStatusHeadByWorktree,
      gitBranchCompareSummaryByWorktree:
        gitBranchCompareSummary !== undefined
          ? {
              ...baseState.gitBranchCompareSummaryByWorktree,
              [activeFile.worktreeId]: gitBranchCompareSummary
            }
          : baseState.gitBranchCompareSummaryByWorktree,
      editorDrafts:
        effectiveDraftText !== undefined
          ? { ...baseState.editorDrafts, [activeFile.id]: effectiveDraftText }
          : baseState.editorDrafts,
      openFiles,
      repos,
      worktreesByRepo,
      detectedWorktreesByRepo,
      projectGroups,
      folderWorkspaces,
      editorBufferIdOf,
      editorBufferViews,
      inlineChatCapabilitiesByHost: capabilitiesByHost
    }
    return resolveEditorPanelInlineChatDrawerTarget({
      state,
      activeFile,
      gitStatusEntries,
      isSingleDiff,
      isDiffSurface,
      isChangesMode,
      isMarkdown,
      mdViewMode,
      markdownRenderMode,
      sideBySide,
      hasCustomEditor,
      fileContent,
      diffContent,
      baselineCache: drawerCaches.baseline,
      draftLimitCache: drawerCaches.draftLimit,
      allowDeferredDraftLimitScan: isDiffSurface,
      settledDraftLimitScanText: settledDraftScanText,
      viewerDiffLimitState
    })
  }, [
    activeFile,
    capabilitiesByHost,
    detectedWorktreesByRepo,
    diffContent,
    drawerCaches,
    editorBufferIdOf,
    editorBufferViews,
    effectiveDraftText,
    fileContent,
    folderWorkspaces,
    gitBranchCompareSummary,
    gitStatusEntries,
    gitStatusHead,
    hasCustomEditor,
    isChangesMode,
    isDiffSurface,
    isMarkdown,
    isSingleDiff,
    markdownRenderMode,
    mdViewMode,
    openFiles,
    projectGroups,
    repos,
    settledDraftScan,
    sideBySide,
    viewerDiffLimitState,
    worktreesByRepo
  ])

  // Reconcile any deferred large-draft line count check once typing settles.
  const pendingDraftLimitText = target?.pendingDraftLimitText ?? null
  useEffect(() => {
    if (!isDiffSurface || pendingDraftLimitText === null) {
      return undefined
    }
    const targetFileId = activeFile.id
    const targetText = pendingDraftLimitText
    const timer = window.setTimeout(() => {
      setSettledDraftScan({ fileId: targetFileId, text: targetText })
    }, DIFF_LIMIT_DRAFT_SETTLE_MS)
    return () => {
      window.clearTimeout(timer)
    }
  }, [activeFile.id, isDiffSurface, pendingDraftLimitText])

  if (!target || !isVisible) {
    return null
  }

  return (
    <InlineChatSectionDrawer
      hostId={target.hostId}
      worktree={target.worktree}
      worktreeId={target.worktreeId}
      fileId={target.fileId}
      viewStateId={viewStateId}
      absoluteFilePath={target.absoluteFilePath}
      filePath={target.filePath}
      originalFilePath={target.originalFilePath}
      workingTreeOldPath={target.workingTreeOldPath}
      originalWorkingTreeOldPath={target.originalWorkingTreeOldPath}
      primaryViewTarget={target.primaryViewTarget}
      originalViewTarget={target.originalViewTarget}
      primarySurfaceKind={target.primarySurfaceKind}
      originalSurfaceKind={target.originalSurfaceKind}
      baselineText={target.baselineText}
      liveText={target.liveText}
      primaryBaselineKey={target.primaryBaselineKey}
      originalBaselineKey={target.originalBaselineKey}
      primaryTargetStale={target.primaryTargetStale}
      originalTargetStale={target.originalTargetStale}
      primaryTargetLoadFailed={target.primaryTargetLoadFailed}
      originalTargetLoadFailed={target.originalTargetLoadFailed}
      primaryAwaitingInitialBody={target.primaryAwaitingInitialBody}
      isUnifiedDiff={target.isUnifiedDiff}
      isLargeDiffLimited={target.isLargeDiffLimited}
      isDiffLimitUnknown={target.isDiffLimitUnknown}
      deferDiffLimitHostGuard={target.deferDiffLimitHostGuard}
      canReanchor={target.canReanchor}
      canDelete={target.canDelete}
      enabled={isVisible}
      onRevealAnchor={onRevealAnchor}
      onSwitchToSideBySide={isDiffSurface && !sideBySide ? onToggleSideBySide : undefined}
      triggerDensity="header"
      tooltipSide="bottom"
    />
  )
}
