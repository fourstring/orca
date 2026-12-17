import {
  useCallback,
  useLayoutEffect,
  useEffect,
  useRef,
  useMemo,
  useState,
  useSyncExternalStore
} from 'react'
import {
  useInlineChatDrawerSideSync,
  type InlineChatDrawerSyncSide,
  type DrawerLeaseSyncParams,
  type RefreshRunTracker,
  type InlineChatDrawerSelectionReadinessParams
} from './use-inline-chat-drawer-side-sync'
export type { DrawerLeaseSyncParams }
import type { InlineChatDiffSide } from './inline-chat-diff-limit-registry'
import {
  getEffectiveInlineChatDiffLayout,
  hasFastInlineChatSurfaceSelection,
  hasLiveInlineChatSurfaceSelection,
  subscribeInlineChatDiffLayout,
  subscribeInlineChatSurfaceRegistry
} from './inline-chat-surface-registry'

const SELECTION_SETTLE_DEBOUNCE_MS = 150

/**
 * Acquire ref-counted shared `resolveInlineChatFile` leases independently per side (primary and
 * optional original), consume each refresh token once per side, and settle against starting
 * generations without cross-side cancellation loops.
 */
export function useInlineChatDrawerLeaseSync(params: DrawerLeaseSyncParams): void {
  const {
    skipPrimary = false,
    canQueryHost,
    primaryKey,
    originalKey,
    combinedKeys,
    primaryRequest,
    originalRequest,
    primaryEntry,
    originalEntry,
    primaryBaselineKey,
    originalBaselineKey,
    pendingRefreshToken,
    pendingRefreshHideCached,
    resolveInlineChatFile,
    onBaselineSettled,
    onRefreshSettled
  } = params

  const currentCombinedKeysRef = useRef(combinedKeys)
  const onRefreshSettledRef = useRef(onRefreshSettled)
  const refreshTrackerRef = useRef<RefreshRunTracker | null>(null)

  useLayoutEffect(() => {
    currentCombinedKeysRef.current = combinedKeys
    onRefreshSettledRef.current = onRefreshSettled
    const expectsOriginal = originalKey !== null && originalRequest !== null
    if (!canQueryHost || pendingRefreshToken === null) {
      refreshTrackerRef.current = null
      return
    }
    const existing = refreshTrackerRef.current
    if (
      !existing ||
      existing.skipPrimary !== skipPrimary ||
      existing.token !== pendingRefreshToken ||
      existing.combinedKeys !== combinedKeys ||
      existing.expectsOriginal !== expectsOriginal
    ) {
      refreshTrackerRef.current = {
        skipPrimary,
        token: pendingRefreshToken,
        combinedKeys,
        hideCached: pendingRefreshHideCached,
        expectsOriginal,
        primary: skipPrimary ? true : null,
        original: null,
        reported: false
      }
    }
  }, [
    skipPrimary,
    canQueryHost,
    combinedKeys,
    onRefreshSettled,
    originalKey,
    originalRequest,
    pendingRefreshHideCached,
    pendingRefreshToken
  ])

  const handleSideRefreshSettled = useCallback(
    (settled: {
      readonly token: number
      readonly side: InlineChatDrawerSyncSide
      readonly key: string
      readonly succeeded: boolean
    }) => {
      const tracker = refreshTrackerRef.current
      if (
        !tracker ||
        tracker.reported ||
        tracker.token !== settled.token ||
        tracker.combinedKeys !== currentCombinedKeysRef.current
      ) {
        return
      }
      tracker[settled.side] = settled.succeeded
      const allSettled =
        tracker.primary !== null && (!tracker.expectsOriginal || tracker.original !== null)
      if (!allSettled) {
        return
      }
      tracker.reported = true
      const allSucceeded =
        tracker.primary === true && (!tracker.expectsOriginal || tracker.original === true)
      onRefreshSettledRef.current({
        token: tracker.token,
        combinedKeys: tracker.combinedKeys,
        hideCached: tracker.hideCached,
        succeeded: allSucceeded
      })
    },
    []
  )

  useInlineChatDrawerSideSync({
    side: 'primary',
    canQueryHost: canQueryHost && !skipPrimary,
    key: primaryKey,
    request: primaryRequest,
    entry: primaryEntry,
    baselineKey: primaryBaselineKey,
    pendingRefreshToken,
    resolveInlineChatFile,
    onBaselineSettled,
    onSideRefreshSettled: handleSideRefreshSettled
  })

  useInlineChatDrawerSideSync({
    side: 'original',
    canQueryHost,
    key: originalKey,
    request: originalRequest,
    entry: originalEntry,
    baselineKey: originalBaselineKey,
    pendingRefreshToken,
    resolveInlineChatFile,
    onBaselineSettled,
    onSideRefreshSettled: handleSideRefreshSettled
  })
}

export type InlineChatDrawerSelectionReadiness = {
  readonly effectiveIsUnifiedDiff: boolean
  readonly isAutoInlineDiff: boolean
  readonly allowedSelectionSides: readonly (InlineChatDiffSide | null)[]
  readonly hasLiveSelection: boolean | null
}

/**
 * Observe Monaco's effective diff layout (including automatic inline collapse) and open-drawer
 * selection readiness using a bounded O(1) preflight on activity events and exact check on settle.
 */
export function useInlineChatDrawerSelectionReadiness(
  params: InlineChatDrawerSelectionReadinessParams
): InlineChatDrawerSelectionReadiness {
  const { enabled, open, openSeq, canReanchor, fileId, viewStateId, sectionKey } = params
  const { hasOriginalSide, isUnifiedDiff, primaryTargetStale, originalTargetStale } = params
  const { primaryTargetLoadFailed, originalTargetLoadFailed, hasLiveSelectionProp } = params

  const observedDiffLayout = useSyncExternalStore(
    subscribeInlineChatDiffLayout,
    () =>
      enabled && hasOriginalSide && !isUnifiedDiff
        ? getEffectiveInlineChatDiffLayout({ fileId, viewStateId, sectionKey })
        : null,
    () => null
  )
  const effectiveIsUnifiedDiff =
    isUnifiedDiff || (hasOriginalSide && observedDiffLayout === 'inline')
  const isAutoInlineDiff = !isUnifiedDiff && effectiveIsUnifiedDiff

  const allowedSelectionSides = useMemo<readonly (InlineChatDiffSide | null)[]>(() => {
    const sides: (InlineChatDiffSide | null)[] = []
    if (!primaryTargetStale && !primaryTargetLoadFailed) {
      if (hasOriginalSide) {
        sides.push('modified', null)
      } else {
        sides.push(null, 'modified')
      }
    }
    if (
      hasOriginalSide &&
      !effectiveIsUnifiedDiff &&
      !originalTargetStale &&
      !originalTargetLoadFailed
    ) {
      sides.push('original')
    }
    return sides
  }, [
    effectiveIsUnifiedDiff,
    hasOriginalSide,
    originalTargetLoadFailed,
    originalTargetStale,
    primaryTargetLoadFailed,
    primaryTargetStale
  ])

  const selectionFilterKey = `${fileId ?? ''}\0${viewStateId ?? ''}\0${sectionKey ?? ''}\0${allowedSelectionSides.join(',')}`
  const [liveSelectionOverride, setLiveSelectionOverride] = useState<{
    readonly filterKey: string
    readonly value: boolean
  } | null>(null)
  const selectionFilterRef = useRef({
    fileId,
    viewStateId,
    sectionKey,
    allowedSides: allowedSelectionSides,
    preferredSide: 'modified' as const
  })
  useLayoutEffect(() => {
    selectionFilterRef.current = {
      fileId,
      viewStateId,
      sectionKey,
      allowedSides: allowedSelectionSides,
      preferredSide: 'modified' as const
    }
  })

  useEffect(() => {
    if (!enabled || !open || !canReanchor || hasLiveSelectionProp) {
      return undefined
    }
    let settleTimer: number | null = null
    const clearSettleTimer = (): void => {
      if (settleTimer !== null) {
        window.clearTimeout(settleTimer)
        settleTimer = null
      }
    }
    const unsubscribe = subscribeInlineChatSurfaceRegistry(() => {
      const fast = hasFastInlineChatSurfaceSelection(selectionFilterRef.current)
      setLiveSelectionOverride((prev) =>
        prev && prev.filterKey === selectionFilterKey && prev.value === fast
          ? prev
          : { filterKey: selectionFilterKey, value: fast }
      )
      clearSettleTimer()
      settleTimer = window.setTimeout(() => {
        settleTimer = null
        const exact = hasLiveInlineChatSurfaceSelection(selectionFilterRef.current)
        setLiveSelectionOverride((prev) =>
          prev && prev.filterKey === selectionFilterKey && prev.value === exact
            ? prev
            : { filterKey: selectionFilterKey, value: exact }
        )
      }, SELECTION_SETTLE_DEBOUNCE_MS)
    })
    return () => {
      clearSettleTimer()
      unsubscribe()
      setLiveSelectionOverride(null)
    }
  }, [canReanchor, enabled, hasLiveSelectionProp, open, selectionFilterKey])

  const hasLiveSelection = useMemo<boolean | null>(() => {
    if (!enabled || !canReanchor || !open) {
      return null
    }
    if (allowedSelectionSides.length === 0) {
      return false
    }
    if (hasLiveSelectionProp) {
      return openSeq >= 0 ? hasLiveSelectionProp() : false
    }
    if (liveSelectionOverride && liveSelectionOverride.filterKey === selectionFilterKey) {
      return liveSelectionOverride.value
    }
    return (
      openSeq >= 0 &&
      hasLiveInlineChatSurfaceSelection({
        fileId,
        viewStateId,
        sectionKey,
        allowedSides: allowedSelectionSides,
        preferredSide: 'modified'
      })
    )
  }, [
    allowedSelectionSides,
    canReanchor,
    enabled,
    fileId,
    hasLiveSelectionProp,
    liveSelectionOverride,
    open,
    openSeq,
    sectionKey,
    selectionFilterKey,
    viewStateId
  ])

  return {
    effectiveIsUnifiedDiff,
    isAutoInlineDiff,
    allowedSelectionSides,
    hasLiveSelection
  }
}
