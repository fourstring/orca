import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  InlineChatRepoIdentitySummary,
  ResolveInlineChatsForFileResult
} from '../../../../shared/inline-chat/inline-chat-types'
import { useAppStore } from '@/store/index'
import { buildInlineChatFileResolutionKey } from '@/store/slices/inline-chat/inline-chat-store-keys'
import { projectInlineChatAnchorsForBuffer } from './inline-chat-buffer-projection'
import {
  deriveDrawerResolutionStatus,
  filterProjectedResolutionByBranchScope,
  findCachedWorktreeRepoIdentity,
  groupDrawerResolutionAnchors,
  useDebouncedLiveBufferText
} from './inline-chat-drawer-anchor-groups'
import {
  inspectResolvedInlineChatBaseline,
  readReadyInlineChatEntryGeneration
} from './inline-chat-drawer-load-coordinator'
import type {
  InlineChatDrawerResolutionParams,
  InlineChatDrawerResolutionState
} from './inline-chat-drawer-types'
import { useInlineChatDrawerLeaseSync } from './use-inline-chat-drawer-lease-sync'
import { useInlineChatDrawerResolutionRequests } from './use-inline-chat-drawer-requests'
import { useInlineChatHostSupport } from './inline-chat-floating-workspace-path'

export function useInlineChatDrawerResolution(
  params: InlineChatDrawerResolutionParams
): InlineChatDrawerResolutionState {
  const {
    scopeKey,
    hostId,
    primaryViewTarget,
    baselineText,
    liveText,
    primaryBaselineKey,
    originalBaselineKey,
    primaryTargetStale,
    primaryAwaitingInitialBody,
    isUnifiedDiff,
    enabled,
    onResetActionError
  } = params

  const [includeOtherState, setIncludeOtherState] = useState({ scopeKey, checked: false })
  const includeOtherBranches =
    includeOtherState.scopeKey === scopeKey ? includeOtherState.checked : false
  const nextTokenRef = useRef(0)
  const [refreshRequest, setRefreshRequest] = useState<{
    readonly token: number
    readonly combinedKeys: string
    readonly kind: 'toggle' | 'retry' | 'background'
    readonly hideCached: boolean
  } | null>(null)
  const [failedRefresh, setFailedRefresh] = useState<{
    readonly token: number
    readonly combinedKeys: string
  } | null>(null)
  const [baselineVersion, setBaselineVersion] = useState(0)

  useEffect(() => {
    if (!enabled) {
      return undefined
    }
    return () => {
      setIncludeOtherState((prev) =>
        prev.checked ? { scopeKey: prev.scopeKey, checked: false } : prev
      )
      setFailedRefresh(null)
    }
  }, [enabled, scopeKey])

  const { capabilities, supported, canQueryHost, retryCapabilities } = useInlineChatHostSupport(
    hostId,
    enabled
  )
  const resolveInlineChatFile = useAppStore((s) => s.resolveInlineChatFile)
  const ensureInlineChatRepoSubscribed = useAppStore((s) => s.ensureInlineChatRepoSubscribed)

  const req = useInlineChatDrawerResolutionRequests({ ...params, includeOtherBranches })
  const primaryEntry = useAppStore((s) => s.inlineChatFileResolutions[req.primaryKey])
  const originalEntry = useAppStore((s) =>
    req.originalKey ? s.inlineChatFileResolutions[req.originalKey] : undefined
  )

  const primaryBaseline = inspectResolvedInlineChatBaseline(
    req.primaryKey,
    primaryBaselineKey,
    resolveInlineChatFile,
    baselineVersion,
    primaryEntry?.result !== null && primaryEntry?.result !== undefined,
    readReadyInlineChatEntryGeneration(primaryEntry)
  )
  const originalBaseline = req.originalKey
    ? inspectResolvedInlineChatBaseline(
        req.originalKey,
        originalBaselineKey,
        resolveInlineChatFile,
        baselineVersion,
        originalEntry?.result !== null && originalEntry?.result !== undefined,
        readReadyInlineChatEntryGeneration(originalEntry)
      )
    : { mismatch: false, failed: false, needsReconcile: false }
  const isReconcilingBaseline =
    primaryAwaitingInitialBody ||
    (canQueryHost &&
      ((!params.sectionStale && primaryBaseline.mismatch && !primaryBaseline.failed) ||
        (originalBaseline.mismatch && !originalBaseline.failed) ||
        (primaryTargetStale &&
          !params.sectionStale &&
          (liveText === null || liveText === undefined || liveText === baselineText))))
  const isBaselineReconciliationFailed =
    canQueryHost &&
    ((!params.sectionStale && primaryBaseline.mismatch && primaryBaseline.failed) ||
      (originalBaseline.mismatch && originalBaseline.failed))

  const activeRefresh =
    refreshRequest !== null && refreshRequest.combinedKeys === req.combinedKeys
      ? refreshRequest
      : null
  const isAwaitingStrictRefresh = canQueryHost && activeRefresh?.hideCached === true
  const isStrictRefreshFailed =
    canQueryHost &&
    !isAwaitingStrictRefresh &&
    failedRefresh !== null &&
    failedRefresh.combinedKeys === req.combinedKeys
  const hideCachedResults = isAwaitingStrictRefresh || isStrictRefreshFailed

  const handleBaselineSettled = useCallback(() => {
    setBaselineVersion((v) => v + 1)
  }, [])
  const handleRefreshSettled = useCallback(
    (settled: {
      readonly token: number
      readonly combinedKeys: string
      readonly hideCached: boolean
      readonly succeeded: boolean
    }) => {
      setRefreshRequest((prev) =>
        prev && prev.token === settled.token && prev.combinedKeys === settled.combinedKeys
          ? null
          : prev
      )
      setFailedRefresh((prev) =>
        settled.succeeded
          ? prev?.combinedKeys === settled.combinedKeys
            ? null
            : prev
          : settled.hideCached
            ? { token: settled.token, combinedKeys: settled.combinedKeys }
            : prev
      )
    },
    []
  )

  useInlineChatDrawerLeaseSync({
    ...req,
    skipPrimary: params.sectionStale,
    canQueryHost,
    primaryEntry,
    originalEntry,
    primaryBaselineKey,
    originalBaselineKey,
    pendingRefreshToken: activeRefresh?.token ?? null,
    pendingRefreshHideCached: activeRefresh?.hideCached === true,
    resolveInlineChatFile,
    onBaselineSettled: handleBaselineSettled,
    onRefreshSettled: handleRefreshSettled
  })

  const entryRepoIdentity =
    primaryEntry?.result?.repoIdentity ?? originalEntry?.result?.repoIdentity ?? null
  const cachedWorktreeRepoIdentity = useAppStore((s) =>
    entryRepoIdentity || !canQueryHost
      ? null
      : findCachedWorktreeRepoIdentity(s.inlineChatFileResolutions, hostId, req.normalizedWorktree)
  )
  const worktreeRepoIdentity: InlineChatRepoIdentitySummary | null =
    entryRepoIdentity ?? cachedWorktreeRepoIdentity
  const repoCommonDirKey =
    worktreeRepoIdentity && worktreeRepoIdentity.kind !== 'unavailable'
      ? worktreeRepoIdentity.repoCommonDirKey
      : null
  const remoteKeysJoined =
    worktreeRepoIdentity?.kind === 'git' ? worktreeRepoIdentity.remoteKeys.join('\0') : ''
  useEffect(() => {
    if (!canQueryHost || !repoCommonDirKey) {
      return undefined
    }
    return ensureInlineChatRepoSubscribed(
      hostId,
      repoCommonDirKey,
      remoteKeysJoined.length > 0 ? remoteKeysJoined.split('\0') : []
    )
  }, [canQueryHost, ensureInlineChatRepoSubscribed, hostId, remoteKeysJoined, repoCommonDirKey])

  const isWritablePrimary =
    primaryViewTarget.kind === 'working-tree' || primaryViewTarget.kind === 'folder'
  const debouncedLiveText = useDebouncedLiveBufferText(
    isWritablePrimary ? liveText : undefined,
    isWritablePrimary ? baselineText : null,
    req.primaryKey
  )
  const projectedPrimaryResult = useMemo<ResolveInlineChatsForFileResult | null>(() => {
    const raw = primaryEntry?.result ?? null
    return !raw || !isWritablePrimary
      ? raw
      : projectInlineChatAnchorsForBuffer({
          resolution: raw,
          baselineText,
          liveText: debouncedLiveText
        })
  }, [baselineText, debouncedLiveText, isWritablePrimary, primaryEntry?.result])

  const filteredPrimaryResult = useMemo(
    () => filterProjectedResolutionByBranchScope(projectedPrimaryResult, includeOtherBranches),
    [includeOtherBranches, projectedPrimaryResult]
  )
  const filteredOriginalResult = useMemo(
    () =>
      filterProjectedResolutionByBranchScope(originalEntry?.result ?? null, includeOtherBranches),
    [includeOtherBranches, originalEntry?.result]
  )

  const suppressRows =
    !enabled || hideCachedResults || isReconcilingBaseline || isBaselineReconciliationFailed
  const effectivePrimaryResult = suppressRows || params.sectionStale ? null : filteredPrimaryResult
  const effectiveOriginalResult = suppressRows ? null : filteredOriginalResult

  const grouped = useMemo(
    () =>
      groupDrawerResolutionAnchors({
        effectivePrimaryResult,
        effectiveOriginalResult,
        hasOriginalSide: req.originalRequest !== null,
        isUnifiedDiff
      }),
    [effectiveOriginalResult, effectivePrimaryResult, isUnifiedDiff, req.originalRequest]
  )

  const statusInfo = deriveDrawerResolutionStatus({
    enabled,
    supported,
    canQueryHost,
    capabilities,
    hasOriginalSide: req.originalRequest !== null,
    hideCachedResults: hideCachedResults || isBaselineReconciliationFailed,
    isToggleFailed: isStrictRefreshFailed || isBaselineReconciliationFailed,
    isReconcilingBaseline,
    primaryEntry,
    originalEntry,
    effectivePrimaryResult,
    effectiveOriginalResult,
    primaryViewTarget,
    repoIdentity: entryRepoIdentity ?? worktreeRepoIdentity
  })

  const handleToggleIncludeOtherBranches = useCallback(
    (checked: boolean) => {
      onResetActionError()
      setIncludeOtherState({ scopeKey, checked })
      const nextPrimaryKey = buildInlineChatFileResolutionKey({
        ...req.primaryRequest,
        includeNonAncestorUnanchored: checked
      })
      const nextOriginalKey = req.originalRequest
        ? buildInlineChatFileResolutionKey({
            ...req.originalRequest,
            includeNonAncestorUnanchored: checked
          })
        : null
      setFailedRefresh(null)
      setRefreshRequest({
        token: ++nextTokenRef.current,
        combinedKeys: `${nextPrimaryKey}\n${nextOriginalKey ?? ''}`,
        kind: 'toggle',
        hideCached: true
      })
    },
    [onResetActionError, req.originalRequest, req.primaryRequest, scopeKey]
  )

  const handleRetry = useCallback(() => {
    onResetActionError()
    retryCapabilities()
    setFailedRefresh(null)
    setRefreshRequest({
      token: ++nextTokenRef.current,
      combinedKeys: req.combinedKeys,
      kind: 'retry',
      hideCached: true
    })
  }, [onResetActionError, req.combinedKeys, retryCapabilities])

  const triggerBackgroundRefresh = useCallback(() => {
    setRefreshRequest({
      token: ++nextTokenRef.current,
      combinedKeys: req.combinedKeys,
      kind: 'background',
      hideCached: false
    })
  }, [req.combinedKeys])

  return {
    supported,
    ...req,
    ...grouped,
    ...statusInfo,
    isToggleRefreshing: isAwaitingStrictRefresh && activeRefresh?.kind === 'toggle',
    isReconcilingBaseline: isReconcilingBaseline || isBaselineReconciliationFailed,
    includeOtherBranches,
    handleToggleIncludeOtherBranches,
    handleRetry,
    triggerBackgroundRefresh
  }
}
