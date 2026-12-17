import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'
import type { InlineChatSectionOwner } from '@/store/slices/inline-chat/inline-chat-store-keys'
import type {
  InlineChatDeleteResult,
  InlineChatReanchorResult,
  InlineChatRepoIdentitySummary,
  InlineChatViewTarget,
  ResolvedInlineAnchor,
  ResolveInlineChatsForFileResult
} from '../../../../shared/inline-chat/inline-chat-types'
import type {
  InlineChatAnchorRect,
  InlineChatFileResolutionEntry,
  InlineChatSurfaceKind,
  ResolveInlineChatFileInput,
  ResolveInlineChatFileOptions
} from '@/store/slices/inline-chat/inline-chat-store-types'
import type { InlineChatDiffSide } from './inline-chat-diff-limit-registry'
import type { InlineChatRevealAnchorHandler } from './inline-chat-reveal-contract'
import type { VerifiedInlineChatSelectionTarget } from './inline-chat-surface-registry'

export type InlineChatDrawerAnchorItem = {
  readonly anchor: ResolvedInlineAnchor
  readonly side: InlineChatDiffSide | null
  readonly isUnifiedOriginalOnly: boolean
}

export type InlineChatDrawerBusyAction = {
  readonly kind: 'reanchor' | 'delete'
  readonly anchorId: string
}

export type InlineChatDrawerReanchorOutcome =
  | { readonly outcome: 'reanchored'; readonly result: InlineChatReanchorResult }
  | { readonly outcome: 'no-selection' }
  | { readonly outcome: 'forbidden' }

export type InlineChatDrawerControllerParams = {
  readonly fileRepoHeadSha?: string
  readonly section?: InlineChatSectionOwner
  readonly sectionDirty?: boolean
  readonly hostId: ExecutionHostId
  readonly worktree: string
  readonly worktreeId: string
  readonly fileId?: string | null
  readonly viewStateId?: string | null
  readonly absoluteFilePath?: string | null
  readonly filePath: string
  readonly originalFilePath?: string | null
  readonly workingTreeOldPath?: string | null
  readonly originalWorkingTreeOldPath?: string | null
  readonly primaryViewTarget: InlineChatViewTarget
  readonly originalViewTarget?: InlineChatViewTarget | null
  readonly primarySurfaceKind: InlineChatSurfaceKind
  readonly originalSurfaceKind?: InlineChatSurfaceKind
  readonly sectionKey?: string | null
  readonly baselineText?: string | null
  readonly liveText?: string | null
  readonly primaryBaselineKey?: string | null
  readonly indexOid?: string | null
  readonly originalBaselineKey?: string | null
  readonly primaryTargetStale?: boolean
  readonly originalTargetStale?: boolean
  readonly primaryTargetLoadFailed?: boolean
  readonly originalTargetLoadFailed?: boolean
  readonly primaryAwaitingInitialBody?: boolean
  readonly isUnifiedDiff?: boolean
  readonly isLargeDiffLimited?: boolean
  readonly isDiffLimitUnknown?: boolean
  readonly deferDiffLimitHostGuard?: boolean
  readonly canReanchor?: boolean
  readonly canDelete?: boolean
  readonly enabled?: boolean
  readonly onRevealAnchor?: InlineChatRevealAnchorHandler
  readonly captureLiveSelection?: () => VerifiedInlineChatSelectionTarget | null
  readonly hasLiveSelection?: () => boolean
}

export type InlineChatDrawerResolutionState = {
  readonly supported: boolean
  readonly normalizedWorktree: string
  readonly normalizedFilePath: string
  readonly normalizedWorkingTreeOldPath: string | null
  readonly normalizedOriginalWorkingTreeOldPath: string | null
  readonly primaryRequest: ResolveInlineChatFileInput
  readonly originalRequest: ResolveInlineChatFileInput | null
  readonly primaryKey: string
  readonly originalKey: string | null
  readonly primaryViewTargetKey: string
  readonly originalViewTargetKey: string | null
  readonly anchored: readonly InlineChatDrawerAnchorItem[]
  readonly originalOnlyAnchored: readonly InlineChatDrawerAnchorItem[]
  readonly unanchored: readonly InlineChatDrawerAnchorItem[]
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly isRefreshing: boolean
  readonly isToggleRefreshing: boolean
  readonly isReconcilingBaseline: boolean
  readonly loadError: string | null
  readonly unavailableReason:
    | Extract<InlineChatRepoIdentitySummary, { kind: 'unavailable' }>['reason']
    | null
  readonly showIncludeOtherBranchesToggle: boolean
  readonly includeOtherBranches: boolean
  readonly hasHiddenNonAncestorUnanchored: boolean
  readonly renameLookupTimedOut: boolean
  readonly renameLimitExceeded: boolean
  readonly handleToggleIncludeOtherBranches: (checked: boolean) => void
  readonly handleRetry: () => void
  readonly triggerBackgroundRefresh: () => void
}

export type InlineChatDrawerControllerResult = {
  readonly supported: boolean
  readonly ownerKey: string
  readonly open: boolean
  readonly setOpen: (open: boolean) => void
  readonly currentFilePath: string
  readonly anchored: readonly InlineChatDrawerAnchorItem[]
  readonly originalOnlyAnchored: readonly InlineChatDrawerAnchorItem[]
  readonly unanchored: readonly InlineChatDrawerAnchorItem[]
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly isRefreshing: boolean
  readonly isToggleRefreshing: boolean
  readonly loadError: string | null
  readonly unavailableReason:
    | Extract<InlineChatRepoIdentitySummary, { kind: 'unavailable' }>['reason']
    | null
  readonly showIncludeOtherBranchesToggle: boolean
  readonly includeOtherBranches: boolean
  readonly hasHiddenNonAncestorUnanchored: boolean
  readonly renameLookupTimedOut: boolean
  readonly renameLimitExceeded: boolean
  readonly isLargeDiffLimited: boolean
  readonly isDiffLimitUnknown: boolean
  readonly isUnifiedDiff: boolean
  readonly isAutoInlineDiff: boolean
  readonly canReanchor: boolean
  readonly canDelete: boolean
  readonly hasLiveSelection: boolean | null
  readonly activeAnchorId: string | null
  readonly activeThreadId: string | null
  readonly actionError: string | null
  readonly busyAction: InlineChatDrawerBusyAction | null
  readonly handleToggleIncludeOtherBranches: (checked: boolean) => void
  readonly handleRetry: () => void
  readonly handleOpenAnchor: (
    item: InlineChatDrawerAnchorItem,
    anchorRect: InlineChatAnchorRect | null
  ) => void
  readonly handleReanchorAnchor: (
    item: InlineChatDrawerAnchorItem
  ) => Promise<InlineChatDrawerReanchorOutcome>
  readonly handleDeleteAnchor: (
    item: InlineChatDrawerAnchorItem
  ) => Promise<InlineChatDeleteResult | void>
  readonly clearActionError: () => void
}

export type InlineChatDrawerResolutionParams = {
  readonly sectionStale?: boolean
  readonly scopeKey: string
  readonly hostId: ExecutionHostId
  readonly worktree: string
  readonly filePath: string
  readonly originalFilePath: string | null
  readonly workingTreeOldPath: string | null
  readonly originalWorkingTreeOldPath: string | null
  readonly primaryViewTarget: InlineChatViewTarget
  readonly originalViewTarget: InlineChatViewTarget | null
  readonly baselineText: string | null
  readonly liveText: string | null | undefined
  readonly primaryBaselineKey: string | null
  readonly originalBaselineKey: string | null
  readonly primaryTargetStale: boolean
  readonly originalTargetStale: boolean
  readonly primaryAwaitingInitialBody: boolean
  readonly isUnifiedDiff: boolean
  readonly enabled: boolean
  readonly onResetActionError: () => void
}

export type InlineChatDrawerActionsParams = {
  readonly section?: InlineChatSectionOwner
  readonly ownerEpoch: number
  readonly targetGenerationKey: string
  readonly enabled: boolean
  readonly open: boolean
  readonly isReconcilingBaseline: boolean
  readonly hostId: ExecutionHostId
  readonly normalizedWorktree: string
  readonly worktreeId: string
  readonly fileId: string | null
  readonly viewStateId: string | null
  readonly absoluteFilePath: string | null
  readonly sectionKey: string | null
  readonly primaryRequest: ResolveInlineChatFileInput
  readonly originalRequest: ResolveInlineChatFileInput | null
  readonly primaryKey: string
  readonly originalKey: string | null
  readonly primaryViewTargetKey: string
  readonly originalViewTargetKey: string | null
  readonly normalizedWorkingTreeOldPath: string | null
  readonly normalizedOriginalWorkingTreeOldPath: string | null
  readonly primarySurfaceKind: InlineChatSurfaceKind
  readonly originalSurfaceKind: InlineChatSurfaceKind
  readonly includeOtherBranches: boolean
  readonly isUnifiedDiff: boolean
  readonly isLargeDiffLimited: boolean
  readonly isDiffLimitUnknown: boolean
  readonly canReanchor: boolean
  readonly canDelete: boolean
  readonly primaryTargetStale: boolean
  readonly originalTargetStale: boolean
  readonly primaryTargetLoadFailed: boolean
  readonly originalTargetLoadFailed: boolean
  readonly primaryAwaitingInitialBody: boolean
  readonly allowedSelectionSides: readonly (InlineChatDiffSide | null)[]
  readonly onRevealAnchor?: InlineChatRevealAnchorHandler
  readonly captureLiveSelection?: () => VerifiedInlineChatSelectionTarget | null
  readonly onRefreshAfterRefusal: () => void
  readonly onCloseDrawer: () => void
}

export type InlineChatDrawerActionsResult = {
  readonly busyAction: InlineChatDrawerBusyAction | null
  readonly actionError: string | null
  readonly clearActionError: () => void
  readonly handleOpenAnchor: (
    item: InlineChatDrawerAnchorItem,
    anchorRect: InlineChatAnchorRect | null
  ) => void
  readonly handleReanchorAnchor: (
    item: InlineChatDrawerAnchorItem
  ) => Promise<InlineChatDrawerReanchorOutcome>
  readonly handleDeleteAnchor: (
    item: InlineChatDrawerAnchorItem
  ) => Promise<InlineChatDeleteResult | void>
}

export type SharedInlineChatResolveFn = (
  params: ResolveInlineChatFileInput,
  options?: ResolveInlineChatFileOptions
) => Promise<ResolveInlineChatsForFileResult | null>

export type SharedInlineChatLoadOrigin = 'initial' | 'stale' | 'refresh' | 'baseline'
export type SharedInlineChatLoadStatus = 'succeeded' | 'failed' | 'aborted' | 'superseded'

export type SharedInlineChatLoadOutcome = {
  readonly generation: number
  readonly origin: SharedInlineChatLoadOrigin
  readonly forceKey: string | null
  readonly status: SharedInlineChatLoadStatus
  readonly result: ResolveInlineChatsForFileResult | null
  readonly baselineDescriptor: string | null
  readonly effectiveBaseline: string | null
  readonly supersededBy: Promise<SharedInlineChatLoadOutcome> | null
}

export type EnsureInFlightArgs = {
  readonly request: ResolveInlineChatFileInput
  readonly force?: boolean
  readonly forceKey?: string | null
  readonly origin?: SharedInlineChatLoadOrigin
  readonly baselineDescriptor?: string | null
  readonly getStoreEntry?: () => InlineChatFileResolutionEntry | undefined
  readonly subscribeStoreEntry?: (listener: () => void) => () => void
}

export type SharedInlineChatKeyConsumer = {
  readonly ensureInFlight: (
    args: EnsureInFlightArgs
  ) => Promise<ResolveInlineChatsForFileResult | null>
  readonly ensureInFlightOutcome: (args: EnsureInFlightArgs) => Promise<SharedInlineChatLoadOutcome>
  readonly release: () => void
}

export type SharedInlineChatResolutionLease = {
  readonly promise: Promise<ResolveInlineChatsForFileResult | null>
  readonly release: () => void
}

export type SharedInFlightLoad = {
  readonly generation: number
  readonly origin: SharedInlineChatLoadOrigin
  readonly forceKey: string | null
  readonly startingBaselineDescriptor: string | null
  readonly startingEffectiveBaseline: string | null
  aborted: boolean
  superseded: boolean
  supersededBy: Promise<SharedInlineChatLoadOutcome> | null
  cancelFollow: (() => void) | null
  readonly controller: AbortController
  readonly outcomePromise: Promise<SharedInlineChatLoadOutcome>
  readonly resultPromise: Promise<ResolveInlineChatsForFileResult | null>
}

export type SharedKeyRecord = {
  readonly consumers: Set<symbol>
  readonly baselineListeners: Map<symbol, () => void>
  inFlight: SharedInFlightLoad | null
}
