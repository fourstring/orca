import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'
import type { ResolvedInlineAnchor } from '../../../../../shared/inline-chat/inline-chat-types'
import { useAppStore } from '@/store/index'
import type { ResolveInlineChatFileInput } from '@/store/slices/inline-chat/inline-chat-store-types'
import { projectInlineChatAnchorsForBuffer } from '../inline-chat-buffer-projection'
import { useDebouncedLiveBufferText } from '../inline-chat-drawer-anchor-groups'
import { computeMutableInlineChatBaselineKey } from '../inline-chat-drawer-baseline-state'
import {
  inspectResolvedInlineChatBaseline,
  readReadyInlineChatEntryGeneration
} from '../inline-chat-drawer-load-coordinator'
import {
  buildInlineChatViewTargetFromParts,
  resolveMonacoInlineChatTarget,
  type MonacoInlineChatTargetInput
} from '../inline-chat-drawer-rename-paths'
import {
  useInlineChatEligibilityStoreState,
  useInlineChatHostSupport
} from '../inline-chat-floating-workspace-path'
import {
  dispatchMonacoBadgeClick,
  doesFloatingWindowMatchMonacoTarget,
  readControlledMonacoActiveAnchorId
} from '../use-inline-chat-drawer-requests'
import {
  useInlineChatDrawerSideSync,
  useInlineChatRepoSubscription
} from '../use-inline-chat-drawer-side-sync'
import {
  installMonacoInlineChatAnchorOverlay,
  type MonacoInlineChatAnchorEditor,
  type MonacoInlineChatBadgeClickPayload,
  type MonacoInlineChatOverlayHandle,
  type MonacoInlineChatOverlayState
} from './monaco-inline-chat-anchor-overlay'

export type {
  MonacoInlineChatAnchorEditor,
  MonacoInlineChatBadgeClickPayload
} from './monaco-inline-chat-anchor-overlay'

const EMPTY_ANCHORS: readonly ResolvedInlineAnchor[] = []
const NOOP = (): void => {}

export type UseMonacoInlineChatAnchorsParams = MonacoInlineChatTargetInput & {
  readonly editor: MonacoInlineChatAnchorEditor | null
  readonly disabled?: boolean
  readonly anchors?: readonly ResolvedInlineAnchor[] | null
  readonly activeAnchorId?: string | null
  readonly onOpenLineAnchors?: (payload: MonacoInlineChatBadgeClickPayload) => void
}

function useResolvedMonacoTarget(enabled: boolean, params: UseMonacoInlineChatAnchorsParams) {
  const { state, openFile, gitStatusEntries } = useInlineChatEligibilityStoreState({
    enabled,
    worktreeId: params.worktreeId,
    fileId: params.fileId,
    relativePath: params.relativePath
  })
  return {
    openFile,
    target: enabled
      ? resolveMonacoInlineChatTarget(state, openFile, gitStatusEntries, params)
      : null
  }
}

/**
 * Reusable editor-agnostic Monaco Inline Chat decoration & dedicated Glyph Margin badge hook.
 * Works on any `ICodeEditor` while reusing the shared ref-counted resolution cache and dirty projection.
 */
export function useMonacoInlineChatAnchors(params: UseMonacoInlineChatAnchorsParams): void {
  const { editor, baselineText, liveText, disabled = false, anchors: explicitAnchors } = params
  const hasExplicitAnchors = explicitAnchors !== undefined && explicitAnchors !== null
  const enabled =
    !disabled && editor !== null && (hasExplicitAnchors || params.relativePath.trim().length > 0)
  const shouldResolveTarget = enabled && params.relativePath.trim().length > 0
  const shouldResolveFromStore = enabled && !hasExplicitAnchors

  const [baselineVersion, setBaselineVersion] = useState(0)
  const handleBaselineSettled = useCallback(() => setBaselineVersion((v) => v + 1), [])

  const { openFile, target } = useResolvedMonacoTarget(shouldResolveTarget, params)
  const resolveInlineChatFile = useAppStore((s) => s.resolveInlineChatFile)
  const openInlineChatFloatingWindow = useAppStore((s) => s.openInlineChatFloatingWindow)
  const hostId = target?.eligible.hostId ?? LOCAL_EXECUTION_HOST_ID
  const { canQueryHost } = useInlineChatHostSupport(
    hostId,
    shouldResolveFromStore && target !== null
  )
  const defaultKey = target?.defaultKey ?? null
  const includeOtherKey = target?.includeOtherKey ?? null
  const defaultEntry = useAppStore((s) =>
    shouldResolveFromStore && defaultKey ? s.inlineChatFileResolutions[defaultKey] : undefined
  )
  const fallbackEntry = useAppStore((s) =>
    shouldResolveFromStore && !defaultEntry && includeOtherKey
      ? s.inlineChatFileResolutions[includeOtherKey]
      : undefined
  )

  const reqHostId = target?.request.hostId ?? null
  const reqWorktree = target?.request.worktree ?? null
  const reqFilePath = target?.request.filePath ?? null
  const reqOldPath = target?.request.workingTreeOldPath
  const reqViewKind = target?.request.viewTarget.kind ?? null
  const reqViewSha =
    target?.request.viewTarget.kind === 'commit'
      ? target.request.viewTarget.commitSha
      : target?.request.viewTarget.kind === 'index' ||
          target?.request.viewTarget.kind === 'working-tree'
        ? target.request.viewTarget.headSha
        : null
  const requestForSync = useMemo<ResolveInlineChatFileInput | null>(() => {
    if (!reqHostId || !reqWorktree || !reqFilePath || !reqViewKind) {
      return null
    }
    return {
      hostId: reqHostId,
      worktree: reqWorktree,
      filePath: reqFilePath,
      viewTarget: buildInlineChatViewTargetFromParts(reqViewKind, reqViewSha),
      ...(reqOldPath ? { workingTreeOldPath: reqOldPath } : {}),
      includeNonAncestorUnanchored: false
    }
  }, [reqFilePath, reqHostId, reqOldPath, reqViewKind, reqViewSha, reqWorktree])

  const isWritable = reqViewKind === 'working-tree' || reqViewKind === 'folder'
  const effectiveOpenFile = openFile ?? target?.eligible.openFile ?? null
  const effectiveBaselineText =
    baselineText !== undefined ? baselineText : target?.eligible.baselineText
  const effectiveLiveText = liveText ?? target?.eligible.liveText
  const diskSignature = isWritable ? effectiveOpenFile?.lastKnownDiskSignature : undefined
  const baselineKey = useMemo(
    () =>
      requestForSync
        ? computeMutableInlineChatBaselineKey({
            viewTarget: requestForSync.viewTarget,
            baselineText: effectiveBaselineText ?? null,
            diskSignature
          })
        : null,
    [diskSignature, effectiveBaselineText, requestForSync]
  )

  const defaultMismatch =
    shouldResolveFromStore && defaultKey
      ? inspectResolvedInlineChatBaseline(
          defaultKey,
          baselineKey,
          resolveInlineChatFile,
          baselineVersion,
          Boolean(defaultEntry?.result),
          readReadyInlineChatEntryGeneration(defaultEntry)
        ).mismatch
      : false
  const fallbackMismatch =
    shouldResolveFromStore && !defaultEntry && includeOtherKey !== null
      ? inspectResolvedInlineChatBaseline(
          includeOtherKey,
          baselineKey,
          resolveInlineChatFile,
          baselineVersion,
          Boolean(fallbackEntry?.result),
          readReadyInlineChatEntryGeneration(fallbackEntry)
        ).mismatch
      : false
  const hasUsableFallback =
    Boolean(fallbackEntry?.result) &&
    (!fallbackEntry?.stale || fallbackEntry.status === 'loading') &&
    !fallbackMismatch
  const useFallback = !defaultEntry && hasUsableFallback
  const activeEntry = useFallback ? fallbackEntry : defaultEntry
  const activeResolutionKey = shouldResolveFromStore
    ? useFallback
      ? includeOtherKey
      : defaultKey
    : null
  const activeBaselineMismatch = useFallback ? fallbackMismatch : defaultMismatch

  useInlineChatDrawerSideSync({
    side: 'primary',
    canQueryHost: shouldResolveFromStore && canQueryHost && !hasUsableFallback,
    key: defaultKey,
    request: requestForSync,
    entry: defaultEntry,
    baselineKey,
    pendingRefreshToken: null,
    resolveInlineChatFile,
    onBaselineSettled: handleBaselineSettled,
    onSideRefreshSettled: NOOP
  })

  useInlineChatRepoSubscription({
    enabled: shouldResolveFromStore && canQueryHost && target !== null,
    hostId,
    worktree: target?.eligible.worktree ?? null,
    entryRepoIdentity: activeEntry?.result?.repoIdentity ?? null
  })

  const suppressUnreconciled =
    (isWritable && effectiveBaselineText == null) || (canQueryHost && activeBaselineMismatch)
  const debouncedLiveText = useDebouncedLiveBufferText(
    isWritable ? effectiveLiveText : undefined,
    isWritable ? effectiveBaselineText : null,
    activeResolutionKey ?? ''
  )
  const hasTarget = target !== null
  const rawResult = activeEntry?.result ?? null
  const anchors = useMemo<readonly ResolvedInlineAnchor[]>(() => {
    if (!enabled) {
      return EMPTY_ANCHORS
    }
    if (hasExplicitAnchors) {
      return explicitAnchors
    }
    if (!hasTarget || suppressUnreconciled || !rawResult) {
      return EMPTY_ANCHORS
    }
    return isWritable
      ? projectInlineChatAnchorsForBuffer({
          resolution: rawResult,
          baselineText: effectiveBaselineText,
          liveText: debouncedLiveText
        }).anchored
      : rawResult.anchored
  }, [
    debouncedLiveText,
    effectiveBaselineText,
    enabled,
    explicitAnchors,
    hasExplicitAnchors,
    hasTarget,
    isWritable,
    rawResult,
    suppressUnreconciled
  ])

  const hasExplicitActiveAnchorId = params.activeAnchorId !== undefined
  const floatingWindow = useAppStore((s) =>
    hasExplicitActiveAnchorId ? null : s.inlineChatFloatingWindow
  )
  const targetMatchAnchorId =
    !hasExplicitActiveAnchorId &&
    target !== null &&
    doesFloatingWindowMatchMonacoTarget(floatingWindow, target)
      ? floatingWindow.mode === 'thread'
        ? floatingWindow.anchorId
        : floatingWindow.existingAnchorId
      : null
  const hasWorkspaceIdentity = Boolean(
    params.worktreeId?.trim() || params.fileId?.trim() || params.worktreeSelector?.trim()
  )
  const controlledCandidateId =
    !hasExplicitActiveAnchorId && hasExplicitAnchors && !hasWorkspaceIdentity && target === null
      ? readControlledMonacoActiveAnchorId(floatingWindow, {
          relativePath: params.relativePath,
          worktreeId: params.worktreeId,
          worktreeSelector: params.worktreeSelector,
          runtimeEnvironmentId: params.runtimeEnvironmentId,
          viewTarget: params.viewTarget,
          side: params.side,
          surfaceKind: params.surfaceKind
        })
      : null
  const rawMatchedAnchorId = target !== null ? targetMatchAnchorId : controlledCandidateId
  const storeActiveAnchorId =
    rawMatchedAnchorId !== null &&
    (!hasExplicitAnchors || anchors.some((a) => a.anchorId === rawMatchedAnchorId))
      ? rawMatchedAnchorId
      : null
  const activeAnchorId = hasExplicitActiveAnchorId ? params.activeAnchorId : storeActiveAnchorId
  const overlayState = useMemo<MonacoInlineChatOverlayState>(
    () => ({ enabled, anchors, activeAnchorId }),
    [activeAnchorId, anchors, enabled]
  )

  const overlayRef = useRef<MonacoInlineChatOverlayHandle | null>(null)
  const latestOverlayStateRef = useRef<MonacoInlineChatOverlayState>(overlayState)
  const clickContextRef = useRef({
    target,
    resolutionKey: activeResolutionKey,
    onOpenLineAnchors: params.onOpenLineAnchors,
    openInlineChatFloatingWindow
  })
  useLayoutEffect(() => {
    latestOverlayStateRef.current = overlayState
    clickContextRef.current = {
      target,
      resolutionKey: activeResolutionKey,
      onOpenLineAnchors: params.onOpenLineAnchors,
      openInlineChatFloatingWindow
    }
  })

  useEffect(() => {
    if (!editor) {
      return undefined
    }
    const handle = installMonacoInlineChatAnchorOverlay({
      editor,
      onBadgeClick: (payload) => dispatchMonacoBadgeClick({ payload, ...clickContextRef.current })
    })
    overlayRef.current = handle
    handle.update(latestOverlayStateRef.current)
    return () => {
      if (overlayRef.current === handle) {
        overlayRef.current = null
      }
      handle.dispose()
    }
  }, [editor])

  useEffect(() => {
    overlayRef.current?.update(overlayState)
  }, [overlayState])
}
