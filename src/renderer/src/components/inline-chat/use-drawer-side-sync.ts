import { useEffect, useLayoutEffect, useRef } from 'react'
import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'
import type { InlineChatRepoIdentitySummary } from '../../../../shared/inline-chat/inline-chat-types'
import { useAppStore } from '@/store/index'
import { appStoreActions } from '@/store/actions'
import { subscribeAppStoreKeys, useAppStoreKeyWhen } from '@/store/use-app-store-keys'
import type {
  InlineChatFileResolutionEntry,
  ResolveInlineChatFileInput
} from '@/store/slices/inline-chat/store-types'
import { findCachedWorktreeRepoIdentity } from './drawer-anchor-groups'
import {
  awaitFinalSharedInlineChatOutcome,
  claimSharedInlineChatConsumer,
  inspectResolvedInlineChatBaseline,
  readReadyInlineChatEntryGeneration,
  shouldAcquireDrawerResolutionEntry,
  type SharedInlineChatKeyConsumer,
  type SharedInlineChatLoadOrigin,
  type SharedInlineChatResolveFn
} from './drawer-load-coordinator'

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

export type RefreshRunTracker = {
  readonly skipPrimary: boolean
  readonly token: number
  readonly combinedKeys: string
  readonly hideCached: boolean
  readonly expectsOriginal: boolean
  primary: boolean | null
  original: boolean | null
  reported: boolean
}

export type InlineChatDrawerSelectionReadinessParams = {
  readonly enabled: boolean
  readonly open: boolean
  readonly openSeq: number
  readonly canReanchor: boolean
  readonly fileId: string | null
  readonly viewStateId: string | null
  readonly sectionKey: string | null
  readonly hasOriginalSide: boolean
  readonly isUnifiedDiff: boolean
  readonly primaryTargetStale: boolean
  readonly originalTargetStale: boolean
  readonly primaryTargetLoadFailed: boolean
  readonly originalTargetLoadFailed: boolean
  readonly hasLiveSelectionProp?: () => boolean
}

export type InlineChatDrawerSyncSide = 'primary' | 'original'

export type InlineChatDrawerSideSyncParams = {
  readonly side: InlineChatDrawerSyncSide
  readonly canQueryHost: boolean
  readonly key: string | null
  readonly request: ResolveInlineChatFileInput | null
  readonly entry: InlineChatFileResolutionEntry | undefined
  readonly baselineKey: string | null
  readonly pendingRefreshToken: number | null
  readonly resolveInlineChatFile: SharedInlineChatResolveFn
  readonly onBaselineSettled: () => void
  readonly onSideRefreshSettled: (settled: {
    readonly token: number
    readonly side: InlineChatDrawerSyncSide
    readonly key: string
    readonly succeeded: boolean
  }) => void
}

/**
 * Own one side's ref-counted shared resolution consumer, consuming each refresh token once
 * independently of the sibling side's stale or loading transitions.
 */
export function useInlineChatDrawerSideSync(args: InlineChatDrawerSideSyncParams): void {
  const {
    side,
    canQueryHost,
    key,
    request,
    entry,
    baselineKey,
    pendingRefreshToken,
    resolveInlineChatFile,
    onBaselineSettled,
    onSideRefreshSettled
  } = args

  const isMountedRef = useRef(true)
  const currentKeyRef = useRef<string | null>(key)
  const pendingRefreshTokenRef = useRef<number | null>(pendingRefreshToken)
  const onBaselineSettledRef = useRef(onBaselineSettled)
  const onSideRefreshSettledRef = useRef(onSideRefreshSettled)
  const consumedRefreshRef = useRef<{ readonly key: string; readonly token: number } | null>(null)
  const consumerRef = useRef<{
    readonly key: string
    readonly resolveFn: SharedInlineChatResolveFn
    readonly consumer: SharedInlineChatKeyConsumer
  } | null>(null)

  useLayoutEffect(() => {
    currentKeyRef.current = key
    pendingRefreshTokenRef.current = pendingRefreshToken
    onBaselineSettledRef.current = onBaselineSettled
    onSideRefreshSettledRef.current = onSideRefreshSettled
  })

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (!canQueryHost || key === null) {
      return undefined
    }
    consumedRefreshRef.current = null
    const consumer = claimSharedInlineChatConsumer({
      key,
      resolveFn: resolveInlineChatFile,
      onBaselineChange: () => {
        if (isMountedRef.current) {
          onBaselineSettledRef.current()
        }
      }
    })
    const owned = { key, resolveFn: resolveInlineChatFile, consumer }
    consumerRef.current = owned
    return () => {
      if (consumerRef.current === owned) {
        consumerRef.current = null
      }
      consumer.release()
    }
  }, [canQueryHost, key, resolveInlineChatFile])

  const hasEntry = entry !== undefined
  const entryHasResult = entry?.result !== null && entry?.result !== undefined
  const entryStatus = entry?.status
  const entryGeneration = entry?.generation
  const entryNeedsStaleRefresh = entry?.stale === true && entry.status !== 'error'

  useEffect(() => {
    if (!canQueryHost || key === null || request === null) {
      return undefined
    }
    const owned = consumerRef.current
    if (!owned || owned.key !== key || owned.resolveFn !== resolveInlineChatFile) {
      return undefined
    }

    const latestEntry = useAppStore.getState().inlineChatFileResolutions[key]
    const latestHasResult = latestEntry?.result !== null && latestEntry?.result !== undefined
    const needsRefreshLaunch =
      pendingRefreshToken !== null &&
      (consumedRefreshRef.current?.key !== key ||
        consumedRefreshRef.current.token !== pendingRefreshToken)
    const baselineInspection = inspectResolvedInlineChatBaseline(
      key,
      baselineKey,
      resolveInlineChatFile,
      undefined,
      latestHasResult,
      readReadyInlineChatEntryGeneration(latestEntry)
    )
    const needsBaselineLaunch = baselineInspection.needsReconcile
    const shouldForce = needsRefreshLaunch || needsBaselineLaunch
    const shouldAcquire =
      shouldForce ||
      shouldAcquireDrawerResolutionEntry({
        entry: latestEntry,
        force: false,
        resolveFn: resolveInlineChatFile,
        key
      })

    if (!shouldAcquire) {
      return undefined
    }

    let origin: SharedInlineChatLoadOrigin
    let forceKey: string | null
    if (needsRefreshLaunch && pendingRefreshToken !== null) {
      origin = 'refresh'
      forceKey = `refresh:${pendingRefreshToken}`
      consumedRefreshRef.current = { key, token: pendingRefreshToken }
    } else if (needsBaselineLaunch) {
      origin = 'baseline'
      forceKey = baselineInspection.effective ? `baseline:${baselineInspection.effective}` : null
    } else if (!latestEntry) {
      origin = 'initial'
      forceKey = null
    } else {
      origin = 'stale'
      forceKey = null
    }

    const outcomePromise = owned.consumer.ensureInFlightOutcome({
      request,
      force: shouldForce,
      forceKey,
      origin,
      baselineDescriptor: baselineKey,
      getStoreEntry: () => useAppStore.getState().inlineChatFileResolutions[key],
      subscribeStoreEntry: (listener) => {
        let lastEntry = useAppStore.getState().inlineChatFileResolutions[key]
        return subscribeAppStoreKeys(['inlineChatFileResolutions'], () => {
          const nextEntry = useAppStore.getState().inlineChatFileResolutions[key]
          if (nextEntry !== lastEntry) {
            lastEntry = nextEntry
            listener()
          }
        })
      }
    })

    if (needsRefreshLaunch && pendingRefreshToken !== null) {
      const tokenForRun = pendingRefreshToken
      const keyForRun = key
      void awaitFinalSharedInlineChatOutcome(
        outcomePromise,
        () =>
          isMountedRef.current &&
          pendingRefreshTokenRef.current === tokenForRun &&
          currentKeyRef.current === keyForRun
      ).then((finalOutcome) => {
        if (
          !finalOutcome ||
          !isMountedRef.current ||
          pendingRefreshTokenRef.current !== tokenForRun ||
          currentKeyRef.current !== keyForRun
        ) {
          return
        }
        onSideRefreshSettledRef.current({
          token: tokenForRun,
          side,
          key: keyForRun,
          succeeded: finalOutcome.status === 'succeeded'
        })
      })
    }

    return undefined
  }, [
    baselineKey,
    canQueryHost,
    entryGeneration,
    entryHasResult,
    entryNeedsStaleRefresh,
    entryStatus,
    hasEntry,
    key,
    pendingRefreshToken,
    request,
    resolveInlineChatFile,
    side
  ])
}

export function useInlineChatRepoSubscription(args: {
  readonly enabled: boolean
  readonly hostId: ExecutionHostId
  readonly worktree: string | null
  readonly entryRepoIdentity: InlineChatRepoIdentitySummary | null
}): void {
  const { enabled, hostId, worktree, entryRepoIdentity } = args
  const ensureInlineChatRepoSubscribed = appStoreActions.ensureInlineChatRepoSubscribed
  const cachedRepoIdentity = useAppStoreKeyWhen(
    !entryRepoIdentity && enabled && Boolean(worktree),
    'inlineChatFileResolutions',
    (resolutions) =>
      worktree ? findCachedWorktreeRepoIdentity(resolutions, hostId, worktree) : null,
    null
  )
  const identity = entryRepoIdentity ?? cachedRepoIdentity
  const repoCommonDirKey =
    identity && identity.kind !== 'unavailable' ? identity.repoCommonDirKey : null
  const remoteKeysJoined = identity?.kind === 'git' ? identity.remoteKeys.join('\0') : ''
  useEffect(() => {
    if (!enabled || !repoCommonDirKey) {
      return undefined
    }
    return ensureInlineChatRepoSubscribed(
      hostId,
      repoCommonDirKey,
      remoteKeysJoined.length > 0 ? remoteKeysJoined.split('\0') : []
    )
  }, [enabled, ensureInlineChatRepoSubscribed, hostId, remoteKeysJoined, repoCommonDirKey])
}
