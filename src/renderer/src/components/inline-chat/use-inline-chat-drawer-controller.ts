import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { normalizeInlineChatWorktreeSelector } from '@/runtime/inline-chat/inline-chat-rpc-target'
import { useAppStore } from '@/store/index'
import { normalizeInlineChatFileKeyPath } from '@/store/slices/inline-chat/inline-chat-store-keys'
import {
  buildDrawerOwnerKey,
  buildDrawerTargetGenerationKey,
  guardMatchingFloatingWindowForLargeDiffLimit
} from './inline-chat-drawer-floating-guard'
import type {
  InlineChatDrawerControllerParams,
  InlineChatDrawerControllerResult
} from './inline-chat-drawer-types'
import { useInlineChatDrawerActions } from './use-inline-chat-drawer-actions'
import { useInlineChatDrawerResolution } from './use-inline-chat-drawer-resolution'
import { useInlineChatDrawerSelectionReadiness } from './use-inline-chat-drawer-selection-readiness'

export type {
  InlineChatDrawerAnchorItem,
  InlineChatDrawerBusyAction,
  InlineChatDrawerControllerParams,
  InlineChatDrawerControllerResult,
  InlineChatDrawerReanchorOutcome
} from './inline-chat-drawer-types'

export function useInlineChatDrawerController(
  params: InlineChatDrawerControllerParams
): InlineChatDrawerControllerResult {
  const {
    hostId,
    worktree,
    worktreeId,
    fileId = null,
    viewStateId = null,
    absoluteFilePath = null,
    filePath,
    originalFilePath = null,
    workingTreeOldPath = null,
    originalWorkingTreeOldPath = null,
    primaryViewTarget,
    originalViewTarget = null,
    primarySurfaceKind,
    originalSurfaceKind = 'monaco-diff-original',
    sectionKey = null,
    baselineText = null,
    liveText = undefined,
    primaryBaselineKey = null,
    originalBaselineKey = null,
    primaryTargetStale = false,
    originalTargetStale = false,
    primaryTargetLoadFailed = false,
    originalTargetLoadFailed = false,
    primaryAwaitingInitialBody = false,
    isUnifiedDiff = false,
    isLargeDiffLimited = false,
    isDiffLimitUnknown = false,
    deferDiffLimitHostGuard = false,
    canReanchor: canReanchorProp = !isLargeDiffLimited && !isDiffLimitUnknown,
    canDelete: canDeleteProp = !isLargeDiffLimited && !isDiffLimitUnknown,
    enabled = true,
    onRevealAnchor,
    captureLiveSelection,
    hasLiveSelection: hasLiveSelectionProp
  } = params

  const blockedByTargetState =
    isLargeDiffLimited ||
    isDiffLimitUnknown ||
    primaryTargetLoadFailed ||
    primaryAwaitingInitialBody
  const canReanchor = canReanchorProp && !blockedByTargetState
  const canDelete = canDeleteProp && !blockedByTargetState

  const normalizedWorktree = useMemo(
    () => normalizeInlineChatWorktreeSelector(worktree),
    [worktree]
  )
  const normalizedFilePath = useMemo(() => normalizeInlineChatFileKeyPath(filePath), [filePath])
  const ownerKey = buildDrawerOwnerKey({
    hostId,
    worktreeId,
    normalizedWorktree,
    fileId,
    normalizedFilePath,
    viewStateId,
    sectionKey
  })

  const [ownerEpoch, setOwnerEpoch] = useState(1)
  const [openState, setOpenState] = useState<{
    readonly ownerKey: string
    readonly epoch: number
    readonly openSeq: number
    readonly open: boolean
  }>({ ownerKey, epoch: 1, openSeq: 0, open: false })
  const open =
    enabled && openState.ownerKey === ownerKey && openState.epoch === ownerEpoch && openState.open

  // Synchronously close and advance owner epoch on owner/visibility transitions.
  useLayoutEffect(() => {
    if (!enabled) {
      return undefined
    }
    return () => {
      setOwnerEpoch((epoch) => epoch + 1)
      setOpenState((prev) => (prev.open ? { ...prev, open: false } : prev))
    }
  }, [enabled, ownerKey])

  const setOpen = useCallback(
    (nextOpen: boolean) => {
      const nextIsOpen = enabled && nextOpen
      setOpenState((prev) => ({
        ownerKey,
        epoch: ownerEpoch,
        openSeq: nextIsOpen ? prev.openSeq + 1 : prev.openSeq,
        open: nextIsOpen
      }))
    },
    [enabled, ownerEpoch, ownerKey]
  )
  const closeDrawer = useCallback(() => {
    setOpenState((prev) => ({ ownerKey, epoch: ownerEpoch, openSeq: prev.openSeq, open: false }))
  }, [ownerEpoch, ownerKey])

  const readiness = useInlineChatDrawerSelectionReadiness({
    enabled,
    open,
    openSeq: openState.openSeq,
    canReanchor,
    fileId,
    viewStateId,
    sectionKey,
    hasOriginalSide: originalViewTarget !== null,
    isUnifiedDiff,
    primaryTargetStale,
    originalTargetStale,
    primaryTargetLoadFailed,
    originalTargetLoadFailed,
    hasLiveSelectionProp
  })

  const clearActionErrorRef = useRef<() => void>(() => {})
  const resetActionError = useCallback(() => clearActionErrorRef.current(), [])

  const resolution = useInlineChatDrawerResolution({
    sectionStale: Boolean(sectionKey && primaryTargetStale),
    scopeKey: ownerKey,
    hostId,
    worktree,
    filePath,
    originalFilePath,
    workingTreeOldPath,
    originalWorkingTreeOldPath,
    primaryViewTarget,
    originalViewTarget,
    baselineText,
    liveText,
    primaryBaselineKey,
    originalBaselineKey,
    primaryTargetStale,
    originalTargetStale,
    primaryAwaitingInitialBody,
    isUnifiedDiff: readiness.effectiveIsUnifiedDiff,
    enabled,
    onResetActionError: resetActionError
  })

  // Synchronously guard same-owner drafts and writable threads when diff enters limited or hard-unknown state.
  const shouldGuardDiffLimit =
    enabled && (isLargeDiffLimited || (isDiffLimitUnknown && !deferDiffLimitHostGuard))
  const limitedActiveWindow = useAppStore((s) =>
    shouldGuardDiffLimit ? s.inlineChatFloatingWindow : null
  )
  const limitedHiddenWindow = useAppStore((s) =>
    shouldGuardDiffLimit && fileId !== null ? (s.inlineChatHiddenByFileId[fileId] ?? null) : null
  )
  useLayoutEffect(() => {
    if (!shouldGuardDiffLimit || (!limitedActiveWindow && !limitedHiddenWindow)) {
      return
    }
    guardMatchingFloatingWindowForLargeDiffLimit(useAppStore.getState(), {
      sectionKey,
      hostId,
      normalizedWorktree: resolution.normalizedWorktree,
      worktreeId,
      fileId,
      viewStateId,
      primaryRequest: resolution.primaryRequest,
      originalRequest: resolution.originalRequest,
      primaryViewTargetKey: resolution.primaryViewTargetKey,
      originalViewTargetKey: resolution.originalViewTargetKey,
      primarySurfaceKind,
      originalSurfaceKind
    })
  }, [
    fileId,
    hostId,
    limitedActiveWindow,
    limitedHiddenWindow,
    originalSurfaceKind,
    primarySurfaceKind,
    resolution.normalizedWorktree,
    resolution.originalRequest,
    resolution.originalViewTargetKey,
    resolution.primaryRequest,
    resolution.primaryViewTargetKey,
    shouldGuardDiffLimit,
    sectionKey,
    viewStateId,
    worktreeId
  ])

  const targetGenerationKey = buildDrawerTargetGenerationKey({
    ownerKey,
    ownerEpoch,
    primarySurfaceKind,
    primaryBaselineKey,
    originalBaselineKey,
    resolution,
    flags: [
      readiness.effectiveIsUnifiedDiff,
      isLargeDiffLimited,
      isDiffLimitUnknown,
      primaryTargetStale,
      originalTargetStale,
      primaryTargetLoadFailed,
      originalTargetLoadFailed,
      primaryAwaitingInitialBody
    ]
  })

  const actions = useInlineChatDrawerActions({
    section: params.section,
    ...resolution,
    ownerEpoch,
    targetGenerationKey,
    enabled,
    open,
    hostId,
    worktreeId,
    fileId,
    viewStateId,
    absoluteFilePath,
    sectionKey,
    primarySurfaceKind,
    originalSurfaceKind,
    isUnifiedDiff: readiness.effectiveIsUnifiedDiff,
    isLargeDiffLimited,
    isDiffLimitUnknown,
    canReanchor,
    canDelete,
    primaryTargetStale,
    originalTargetStale,
    primaryTargetLoadFailed,
    originalTargetLoadFailed,
    primaryAwaitingInitialBody,
    allowedSelectionSides: readiness.allowedSelectionSides,
    onRevealAnchor,
    captureLiveSelection,
    onRefreshAfterRefusal: resolution.triggerBackgroundRefresh,
    onCloseDrawer: closeDrawer
  })
  useEffect(() => {
    clearActionErrorRef.current = actions.clearActionError
  }, [actions.clearActionError])

  const activeAnchorId = useAppStore((s) =>
    s.inlineChatFloatingWindow?.mode === 'thread' && s.inlineChatFloatingWindow.hostId === hostId
      ? s.inlineChatFloatingWindow.anchorId
      : null
  )
  const activeThreadId = useAppStore((s) =>
    s.inlineChatFloatingWindow?.mode === 'thread' && s.inlineChatFloatingWindow.hostId === hostId
      ? s.inlineChatFloatingWindow.threadId
      : null
  )

  return {
    supported: resolution.supported,
    ownerKey,
    open,
    setOpen,
    currentFilePath: resolution.normalizedFilePath,
    anchored: resolution.anchored,
    originalOnlyAnchored: resolution.originalOnlyAnchored,
    unanchored: resolution.unanchored,
    status: resolution.status,
    isRefreshing: resolution.isRefreshing,
    isToggleRefreshing: resolution.isToggleRefreshing,
    loadError: resolution.loadError,
    unavailableReason: resolution.unavailableReason,
    showIncludeOtherBranchesToggle: resolution.showIncludeOtherBranchesToggle,
    includeOtherBranches: resolution.includeOtherBranches,
    hasHiddenNonAncestorUnanchored: resolution.hasHiddenNonAncestorUnanchored,
    renameLookupTimedOut: resolution.renameLookupTimedOut,
    renameLimitExceeded: resolution.renameLimitExceeded,
    isLargeDiffLimited,
    isDiffLimitUnknown,
    isUnifiedDiff: readiness.effectiveIsUnifiedDiff,
    isAutoInlineDiff: readiness.isAutoInlineDiff,
    canReanchor,
    canDelete,
    hasLiveSelection: readiness.hasLiveSelection,
    activeAnchorId,
    activeThreadId,
    actionError: actions.actionError,
    busyAction: actions.busyAction,
    handleToggleIncludeOtherBranches: resolution.handleToggleIncludeOtherBranches,
    handleRetry: resolution.handleRetry,
    handleOpenAnchor: actions.handleOpenAnchor,
    handleReanchorAnchor: actions.handleReanchorAnchor,
    handleDeleteAnchor: actions.handleDeleteAnchor,
    clearActionError: actions.clearActionError
  }
}
