import { useCallback, useLayoutEffect, useRef } from 'react'
import type {
  InlineChatFileResolutionEntry,
  ResolveInlineChatFileInput
} from '@/store/slices/inline-chat/inline-chat-store-types'
import type { SharedInlineChatResolveFn } from './inline-chat-drawer-load-coordinator'
import {
  useInlineChatDrawerSideSync,
  type InlineChatDrawerSyncSide
} from './use-inline-chat-drawer-side-sync'

export type DrawerLeaseSyncParams = {
  readonly skipPrimary?: boolean
  readonly canQueryHost: boolean
  readonly primaryKey: string
  readonly originalKey: string | null
  readonly combinedKeys: string
  readonly primaryRequest: ResolveInlineChatFileInput
  readonly originalRequest: ResolveInlineChatFileInput | null
  readonly primaryEntry: InlineChatFileResolutionEntry | undefined
  readonly originalEntry: InlineChatFileResolutionEntry | undefined
  readonly primaryBaselineKey: string | null
  readonly originalBaselineKey: string | null
  readonly pendingRefreshToken: number | null
  readonly pendingRefreshHideCached: boolean
  readonly resolveInlineChatFile: SharedInlineChatResolveFn
  readonly onBaselineSettled: () => void
  readonly onRefreshSettled: (settled: {
    readonly token: number
    readonly combinedKeys: string
    readonly hideCached: boolean
    readonly succeeded: boolean
  }) => void
}

type RefreshRunTracker = {
  readonly skipPrimary: boolean
  readonly token: number
  readonly combinedKeys: string
  readonly hideCached: boolean
  readonly expectsOriginal: boolean
  primary: boolean | null
  original: boolean | null
  reported: boolean
}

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
