import { useEffect, useState } from 'react'
import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'
import type {
  InlineChatCapabilities,
  InlineChatRepoIdentitySummary,
  InlineChatThreadLiveState,
  InlineChatViewTarget,
  ResolvedInlineAnchor,
  ResolvedInlineChatThread,
  ResolveInlineChatsForFileResult
} from '../../../../shared/inline-chat/inline-chat-types'
import type {
  InlineChatFileResolutionEntry,
  InlineChatFloatingWindowState
} from '@/store/slices/inline-chat/inline-chat-store-types'
import { mergeInlineChatDiffSideResolutions } from './inline-chat-diff-limit-registry'
import type { InlineChatDrawerAnchorItem } from './inline-chat-drawer-types'
import { pickPreferredInlineChatThreadForAnchor } from './inline-chat-reveal-contract'

const LIVE_STATE_PRIORITY: Record<InlineChatThreadLiveState, number> = {
  idle: 0,
  working: 1,
  'waiting-approval': 2
}

const DIRTY_PROJECTION_DEBOUNCE_MS = 150

export function useDebouncedLiveBufferText(
  liveText: string | null | undefined,
  baselineText: string | null | undefined,
  resetKey: string
): string | null | undefined {
  const isClean = liveText === null || liveText === undefined || liveText === baselineText
  const [debouncedState, setDebouncedState] = useState<{
    readonly resetKey: string
    readonly text: string | null | undefined
  }>({ resetKey, text: liveText })

  useEffect(() => {
    if (isClean) {
      return undefined
    }
    const timer = window.setTimeout(() => {
      setDebouncedState({ resetKey, text: liveText })
    }, DIRTY_PROJECTION_DEBOUNCE_MS)
    return () => {
      window.clearTimeout(timer)
    }
  }, [isClean, liveText, resetKey])

  if (isClean) {
    return liveText
  }
  return debouncedState.resetKey === resetKey ? debouncedState.text : liveText
}

/**
 * Reapply Spec §4.4 non-ancestor filtering after local dirty-buffer projection demotes an
 * anchored non-ancestor commit anchor into `unanchored`. Preserves folder, uncommitted, ancestor,
 * and backend-admitted same-store `commit-missing` entries.
 */
export function filterProjectedResolutionByBranchScope(
  resolution: ResolveInlineChatsForFileResult | null,
  includeNonAncestor: boolean
): ResolveInlineChatsForFileResult | null {
  if (!resolution || includeNonAncestor || resolution.unanchored.length === 0) {
    return resolution
  }
  let filteredAny = false
  const visibleUnanchored: ResolvedInlineAnchor[] = []
  for (const anchor of resolution.unanchored) {
    const isNonAncestorDemotedCommit =
      anchor.anchorKind === 'commit' &&
      !anchor.isAncestorCommit &&
      !(anchor.resolution.kind === 'unanchored' && anchor.resolution.reason === 'commit-missing')
    if (isNonAncestorDemotedCommit) {
      filteredAny = true
      continue
    }
    visibleUnanchored.push(anchor)
  }
  if (!filteredAny) {
    return resolution
  }
  return {
    ...resolution,
    unanchored: visibleUnanchored,
    hasHiddenNonAncestorUnanchored: true
  }
}

export function findCachedWorktreeRepoIdentity(
  resolutions: Record<string, InlineChatFileResolutionEntry>,
  hostId: ExecutionHostId,
  normalizedWorktree: string
): InlineChatRepoIdentitySummary | null {
  for (const entry of Object.values(resolutions)) {
    if (
      entry.request.hostId === hostId &&
      entry.request.worktree === normalizedWorktree &&
      entry.result &&
      entry.result.repoIdentity.kind !== 'unavailable'
    ) {
      return entry.result.repoIdentity
    }
  }
  return null
}

export function groupDrawerResolutionAnchors(args: {
  readonly effectivePrimaryResult: ResolveInlineChatsForFileResult | null
  readonly effectiveOriginalResult: ResolveInlineChatsForFileResult | null
  readonly hasOriginalSide: boolean
  readonly isUnifiedDiff: boolean
}): {
  readonly anchored: readonly InlineChatDrawerAnchorItem[]
  readonly originalOnlyAnchored: readonly InlineChatDrawerAnchorItem[]
  readonly unanchored: readonly InlineChatDrawerAnchorItem[]
  readonly hasHiddenNonAncestorUnanchored: boolean
  readonly renameLimitExceeded: boolean
  readonly renameLookupTimedOut: boolean
} {
  const { effectivePrimaryResult, effectiveOriginalResult, hasOriginalSide, isUnifiedDiff } = args
  if (!hasOriginalSide) {
    return {
      anchored: (effectivePrimaryResult?.anchored ?? []).map((anchor) => ({
        anchor,
        side: null,
        isUnifiedOriginalOnly: false
      })),
      originalOnlyAnchored: [],
      unanchored: (effectivePrimaryResult?.unanchored ?? []).map((anchor) => ({
        anchor,
        side: null,
        isUnifiedOriginalOnly: false
      })),
      hasHiddenNonAncestorUnanchored:
        effectivePrimaryResult?.hasHiddenNonAncestorUnanchored === true,
      renameLimitExceeded: effectivePrimaryResult?.renameLimitExceeded === true,
      renameLookupTimedOut: effectivePrimaryResult?.renameLookupTimedOut === true
    }
  }
  const merged = mergeInlineChatDiffSideResolutions({
    original: effectiveOriginalResult,
    modified: effectivePrimaryResult
  })
  return {
    anchored: (isUnifiedDiff ? merged.modifiedAnchored : merged.anchored).map((item) => ({
      anchor: item.anchor,
      side: item.primarySide,
      isUnifiedOriginalOnly: false
    })),
    originalOnlyAnchored: isUnifiedDiff
      ? merged.originalOnlyAnchored.map((item) => ({
          anchor: item.anchor,
          side: 'original',
          isUnifiedOriginalOnly: true
        }))
      : [],
    unanchored: merged.unanchored.map((item) => ({
      anchor: item.anchor,
      side: item.primarySide,
      isUnifiedOriginalOnly: false
    })),
    hasHiddenNonAncestorUnanchored: merged.hasHiddenNonAncestorUnanchored,
    renameLimitExceeded: merged.renameLimitExceeded,
    renameLookupTimedOut: merged.renameLookupTimedOut
  }
}

export function deriveDrawerResolutionStatus(args: {
  readonly enabled: boolean
  readonly supported: boolean
  readonly canQueryHost: boolean
  readonly capabilities: InlineChatCapabilities | undefined
  readonly hasOriginalSide: boolean
  readonly hideCachedResults: boolean
  readonly isToggleFailed: boolean
  readonly isReconcilingBaseline: boolean
  readonly primaryEntry: InlineChatFileResolutionEntry | undefined
  readonly originalEntry: InlineChatFileResolutionEntry | undefined
  readonly effectivePrimaryResult: ResolveInlineChatsForFileResult | null
  readonly effectiveOriginalResult: ResolveInlineChatsForFileResult | null
  readonly primaryViewTarget: InlineChatViewTarget
  readonly repoIdentity: InlineChatRepoIdentitySummary | null
}): {
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly isRefreshing: boolean
  readonly loadError: string | null
  readonly unavailableReason:
    | Extract<InlineChatRepoIdentitySummary, { kind: 'unavailable' }>['reason']
    | null
  readonly showIncludeOtherBranchesToggle: boolean
} {
  const {
    enabled,
    supported,
    canQueryHost,
    capabilities,
    hasOriginalSide,
    hideCachedResults,
    isToggleFailed,
    isReconcilingBaseline,
    primaryEntry,
    originalEntry,
    effectivePrimaryResult,
    effectiveOriginalResult,
    primaryViewTarget,
    repoIdentity
  } = args

  if (!enabled) {
    return {
      status: 'idle',
      isRefreshing: false,
      loadError: null,
      unavailableReason: null,
      showIncludeOtherBranchesToggle: primaryViewTarget.kind !== 'folder'
    }
  }

  const hasAnyResult =
    !hideCachedResults &&
    !isReconcilingBaseline &&
    (effectivePrimaryResult !== null || (hasOriginalSide && effectiveOriginalResult !== null))
  const isAnyLoading =
    (hideCachedResults && !isToggleFailed) ||
    isReconcilingBaseline ||
    (canQueryHost && (!primaryEntry || primaryEntry.status === 'loading')) ||
    (canQueryHost && hasOriginalSide && (!originalEntry || originalEntry.status === 'loading'))
  const loadError =
    hideCachedResults && !isToggleFailed
      ? null
      : (primaryEntry?.error ?? originalEntry?.error ?? null)
  const status: 'idle' | 'loading' | 'ready' | 'error' = hasAnyResult
    ? 'ready'
    : (isToggleFailed || loadError !== null) && !isAnyLoading
      ? 'error'
      : isAnyLoading || (enabled && capabilities === undefined && supported)
        ? 'loading'
        : 'idle'
  const isRefreshing =
    hasAnyResult &&
    (primaryEntry?.stale === true ||
      primaryEntry?.status === 'loading' ||
      originalEntry?.stale === true ||
      originalEntry?.status === 'loading')

  return {
    status,
    isRefreshing,
    loadError,
    unavailableReason: repoIdentity?.kind === 'unavailable' ? repoIdentity.reason : null,
    showIncludeOtherBranchesToggle:
      primaryViewTarget.kind !== 'folder' && repoIdentity?.kind !== 'folder'
  }
}

export function pickMonacoLineAnchorTarget(
  anchors: readonly ResolvedInlineAnchor[],
  hostId: ExecutionHostId,
  floatingWindow: InlineChatFloatingWindowState | null
): { readonly anchor: ResolvedInlineAnchor; readonly thread: ResolvedInlineChatThread } | null {
  if (floatingWindow?.mode === 'thread' && floatingWindow.hostId === hostId) {
    const activeAnchor = anchors.find((anchor) => anchor.anchorId === floatingWindow.anchorId)
    const activeThread = activeAnchor
      ? pickPreferredInlineChatThreadForAnchor(activeAnchor, hostId, floatingWindow)
      : null
    if (activeAnchor && activeThread) {
      return { anchor: activeAnchor, thread: activeThread }
    }
  }
  let best: {
    readonly anchor: ResolvedInlineAnchor
    readonly thread: ResolvedInlineChatThread
  } | null = null
  for (const anchor of anchors) {
    const thread = pickPreferredInlineChatThreadForAnchor(anchor, hostId, floatingWindow)
    if (!thread) {
      continue
    }
    const isBetter =
      !best ||
      (LIVE_STATE_PRIORITY[thread.liveState] - LIVE_STATE_PRIORITY[best.thread.liveState] ||
        thread.updatedAt - best.thread.updatedAt ||
        thread.createdAt - best.thread.createdAt) > 0
    if (isBetter) {
      best = { anchor, thread }
    }
  }
  return best
}
