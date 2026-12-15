import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'
import type { ResolvedInlineAnchor } from '../../../../../shared/inline-chat/inline-chat-types'
import { useAppStore } from '@/store/index'
import type {
  InlineChatFloatingWindowState,
  OpenInlineChatFloatingWindowInput,
  ResolveInlineChatFileInput
} from '@/store/slices/inline-chat/inline-chat-store-types'
import { projectInlineChatAnchorsForBuffer } from '../inline-chat-buffer-projection'
import { useDebouncedLiveBufferText } from '../inline-chat-drawer-anchor-groups'
import { computeMutableInlineChatBaselineKey } from '../inline-chat-drawer-baseline-state'
import {
  buildInlineChatViewTargetFromParts,
  resolveMonacoInlineChatTarget,
  type MonacoInlineChatTargetInput,
  type ResolvedMonacoInlineChatTarget
} from '../inline-chat-drawer-rename-paths'
import {
  useInlineChatEligibilityStoreState,
  useInlineChatHostSupport,
  useInlineChatRepoSubscription
} from '../inline-chat-floating-workspace-path'
import { useInlineChatDrawerSideSync } from '../use-inline-chat-drawer-side-sync'
import { pickMonacoLineAnchorTarget } from './monaco-inline-chat-anchor-geometry'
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

function readFloatingWindowFromStore(): InlineChatFloatingWindowState | null {
  return useAppStore.getState().inlineChatFloatingWindow
}

export type UseMonacoInlineChatAnchorsParams = MonacoInlineChatTargetInput & {
  readonly editor: MonacoInlineChatAnchorEditor | null
  readonly disabled?: boolean
  readonly anchors?: readonly ResolvedInlineAnchor[] | null
  readonly activeAnchorId?: string | null
  readonly onOpenLineAnchors?: (payload: MonacoInlineChatBadgeClickPayload) => void
}

function dispatchMonacoBadgeClick(args: {
  readonly payload: MonacoInlineChatBadgeClickPayload
  readonly target: ResolvedMonacoInlineChatTarget | null
  readonly resolutionKey: string | null
  readonly onOpenLineAnchors?: (payload: MonacoInlineChatBadgeClickPayload) => void
  readonly openInlineChatFloatingWindow: (input: OpenInlineChatFloatingWindowInput) => void
}): void {
  const { payload, target, resolutionKey, onOpenLineAnchors, openInlineChatFloatingWindow } = args
  if (onOpenLineAnchors) {
    onOpenLineAnchors(payload)
    return
  }
  if (!target) {
    return
  }
  const { eligible } = target
  const picked = pickMonacoLineAnchorTarget(
    payload.anchors,
    eligible.hostId,
    readFloatingWindowFromStore()
  )
  if (!picked) {
    return
  }
  openInlineChatFloatingWindow({
    hostId: eligible.hostId,
    worktree: eligible.worktree,
    worktreeId: eligible.worktreeId,
    fileId: eligible.fileId,
    filePath: eligible.filePath,
    viewTarget: eligible.viewTarget,
    resolutionKey,
    surfaceKind: eligible.surfaceKind,
    anchorId: picked.anchor.anchorId,
    threadId: picked.thread.threadId,
    sessionId: picked.thread.sessionId,
    anchorSnapshot: picked.anchor,
    anchorRect: payload.anchorRect
  })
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
  const shouldResolveFromStore = enabled && !hasExplicitAnchors

  const {
    state: eligibilityState,
    openFile,
    gitStatusEntries
  } = useInlineChatEligibilityStoreState({
    enabled: shouldResolveFromStore,
    worktreeId: params.worktreeId,
    fileId: params.fileId
  })
  const resolveInlineChatFile = useAppStore((s) => s.resolveInlineChatFile)
  const openInlineChatFloatingWindow = useAppStore((s) => s.openInlineChatFloatingWindow)

  const target = shouldResolveFromStore
    ? resolveMonacoInlineChatTarget(eligibilityState, openFile, gitStatusEntries, params)
    : null
  const hostId = target?.eligible.hostId ?? LOCAL_EXECUTION_HOST_ID
  const { canQueryHost } = useInlineChatHostSupport(hostId, target !== null)
  const defaultKey = target?.defaultKey ?? null
  const includeOtherKey = target?.includeOtherKey ?? null
  const defaultEntry = useAppStore((s) =>
    defaultKey ? s.inlineChatFileResolutions[defaultKey] : undefined
  )
  const fallbackEntry = useAppStore((s) =>
    !defaultEntry && includeOtherKey ? s.inlineChatFileResolutions[includeOtherKey] : undefined
  )
  const activeEntry = defaultEntry ?? fallbackEntry
  const activeResolutionKey = defaultEntry
    ? defaultKey
    : fallbackEntry
      ? includeOtherKey
      : defaultKey
  const hasUsableFallback =
    fallbackEntry !== undefined &&
    fallbackEntry.result !== null &&
    (!fallbackEntry.stale || fallbackEntry.status === 'loading')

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
  const effectiveBaselineText =
    baselineText !== undefined ? baselineText : target?.eligible.baselineText
  const effectiveLiveText = liveText ?? target?.eligible.liveText
  const diskSignature = isWritable ? openFile?.lastKnownDiskSignature : undefined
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

  useInlineChatDrawerSideSync({
    side: 'primary',
    canQueryHost: canQueryHost && !hasUsableFallback,
    key: defaultKey,
    request: requestForSync,
    entry: defaultEntry,
    baselineKey,
    pendingRefreshToken: null,
    resolveInlineChatFile,
    onBaselineSettled: NOOP,
    onSideRefreshSettled: NOOP
  })

  useInlineChatRepoSubscription({
    enabled: canQueryHost && target !== null,
    hostId,
    worktree: target?.eligible.worktree ?? null,
    entryRepoIdentity: activeEntry?.result?.repoIdentity ?? null
  })

  const isDirtyBuffer =
    isWritable &&
    (openFile?.isDirty === true ||
      (effectiveBaselineText != null &&
        effectiveLiveText !== undefined &&
        effectiveLiveText !== effectiveBaselineText))
  const suppressUnprojectedDirty = isWritable && isDirtyBuffer && effectiveBaselineText == null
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
    if (!hasTarget || suppressUnprojectedDirty || !rawResult) {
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
    suppressUnprojectedDirty
  ])

  const storeActiveAnchorId = useAppStore((s) => {
    const win = s.inlineChatFloatingWindow
    if (!win || !hasTarget || win.hostId !== hostId) {
      return null
    }
    return win.mode === 'thread' ? win.anchorId : win.existingAnchorId
  })
  const overlayState = useMemo<MonacoInlineChatOverlayState>(
    () => ({
      enabled,
      anchors,
      activeAnchorId:
        params.activeAnchorId !== undefined ? params.activeAnchorId : storeActiveAnchorId
    }),
    [anchors, enabled, params.activeAnchorId, storeActiveAnchorId]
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
