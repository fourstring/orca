import { useMemo } from 'react'
import {
  LOCAL_EXECUTION_HOST_ID,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import type {
  InlineChatViewTarget,
  ResolvedInlineAnchor
} from '../../../../shared/inline-chat/inline-chat-types'
import {
  normalizeInlineChatWorktreeSelector,
  resolveInlineChatCanonicalHostId
} from '@/runtime/inline-chat/inline-chat-rpc-target'
import { useAppStore } from '@/store/index'
import { areInlineChatViewTargetsEqual } from '@/store/slices/inline-chat/inline-chat-state-equality'
import {
  buildInlineChatFileResolutionKey,
  normalizeInlineChatFileKeyPath,
  serializeInlineChatViewTargetKey
} from '@/store/slices/inline-chat/inline-chat-store-keys'
import type {
  InlineChatFloatingWindowState,
  InlineChatSurfaceKind,
  OpenInlineChatFloatingWindowInput,
  ResolveInlineChatFileInput
} from '@/store/slices/inline-chat/inline-chat-store-types'
import { buildDrawerResolutionRequest } from './inline-chat-drawer-load-coordinator'
import type { ResolvedMonacoInlineChatTarget } from './inline-chat-drawer-rename-paths'
import { pickMonacoLineAnchorTarget } from './surfaces/monaco-inline-chat-anchor-geometry'
import type { MonacoInlineChatBadgeClickPayload } from './surfaces/monaco-inline-chat-anchor-overlay'

function rebuildViewTarget(
  kind: InlineChatViewTarget['kind'],
  commitSha: string | null,
  headSha: string | null
): InlineChatViewTarget {
  if (kind === 'commit') {
    return { kind: 'commit', commitSha: commitSha ?? '' }
  }
  if (kind === 'index') {
    return { kind: 'index', headSha }
  }
  if (kind === 'working-tree') {
    return { kind: 'working-tree', headSha }
  }
  return { kind: 'folder' }
}

export function useInlineChatDrawerResolutionRequests(args: {
  readonly hostId: ExecutionHostId
  readonly worktree: string
  readonly filePath: string
  readonly originalFilePath: string | null
  readonly workingTreeOldPath: string | null
  readonly originalWorkingTreeOldPath: string | null
  readonly primaryViewTarget: InlineChatViewTarget
  readonly originalViewTarget: InlineChatViewTarget | null
  readonly includeOtherBranches: boolean
}) {
  const {
    hostId,
    worktree,
    filePath,
    originalFilePath,
    workingTreeOldPath,
    originalWorkingTreeOldPath,
    primaryViewTarget,
    originalViewTarget,
    includeOtherBranches
  } = args
  const normalizedWorktree = normalizeInlineChatWorktreeSelector(worktree)
  const normalizedFilePath = normalizeInlineChatFileKeyPath(filePath)
  const normalizedOriginalFilePath = originalFilePath
    ? normalizeInlineChatFileKeyPath(originalFilePath)
    : null
  const normalizedWorkingTreeOldPath = workingTreeOldPath
    ? normalizeInlineChatFileKeyPath(workingTreeOldPath)
    : null
  const normalizedOriginalWorkingTreeOldPath = originalWorkingTreeOldPath
    ? normalizeInlineChatFileKeyPath(originalWorkingTreeOldPath)
    : null
  const primaryViewTargetKey = serializeInlineChatViewTargetKey(primaryViewTarget)
  const originalViewTargetKey = originalViewTarget
    ? serializeInlineChatViewTargetKey(originalViewTarget)
    : null
  const primaryKind = primaryViewTarget.kind
  const primaryCommitSha = primaryViewTarget.kind === 'commit' ? primaryViewTarget.commitSha : null
  const primaryHeadSha =
    primaryViewTarget.kind === 'index' || primaryViewTarget.kind === 'working-tree'
      ? primaryViewTarget.headSha
      : null
  const originalKind = originalViewTarget?.kind ?? null
  const originalCommitSha =
    originalViewTarget?.kind === 'commit' ? originalViewTarget.commitSha : null
  const originalHeadSha =
    originalViewTarget?.kind === 'index' || originalViewTarget?.kind === 'working-tree'
      ? originalViewTarget.headSha
      : null

  const primaryRequest = useMemo(
    () =>
      buildDrawerResolutionRequest({
        hostId,
        worktree: normalizedWorktree,
        filePath: normalizedFilePath,
        viewTarget: rebuildViewTarget(primaryKind, primaryCommitSha, primaryHeadSha),
        workingTreeOldPath: normalizedWorkingTreeOldPath,
        includeNonAncestorUnanchored: includeOtherBranches
      }),
    [
      hostId,
      includeOtherBranches,
      normalizedFilePath,
      normalizedWorkingTreeOldPath,
      normalizedWorktree,
      primaryCommitSha,
      primaryHeadSha,
      primaryKind
    ]
  )
  const originalRequest = useMemo(
    () =>
      originalKind !== null
        ? buildDrawerResolutionRequest({
            hostId,
            worktree: normalizedWorktree,
            filePath: normalizedOriginalFilePath ?? normalizedFilePath,
            viewTarget: rebuildViewTarget(originalKind, originalCommitSha, originalHeadSha),
            workingTreeOldPath: normalizedOriginalWorkingTreeOldPath,
            includeNonAncestorUnanchored: includeOtherBranches
          })
        : null,
    [
      hostId,
      includeOtherBranches,
      normalizedFilePath,
      normalizedOriginalFilePath,
      normalizedOriginalWorkingTreeOldPath,
      normalizedWorktree,
      originalCommitSha,
      originalHeadSha,
      originalKind
    ]
  )
  const primaryKey = useMemo(
    () => buildInlineChatFileResolutionKey(primaryRequest),
    [primaryRequest]
  )
  const originalKey = useMemo(
    () => (originalRequest ? buildInlineChatFileResolutionKey(originalRequest) : null),
    [originalRequest]
  )

  return {
    normalizedWorktree,
    normalizedFilePath,
    normalizedWorkingTreeOldPath,
    normalizedOriginalWorkingTreeOldPath,
    primaryViewTargetKey,
    originalViewTargetKey,
    primaryRequest,
    originalRequest,
    primaryKey,
    originalKey,
    combinedKeys: `${primaryKey}\n${originalKey ?? ''}`
  }
}

function isConflictingDiffSide(left: InlineChatSurfaceKind, right: InlineChatSurfaceKind): boolean {
  return (
    (left === 'monaco-diff-original' || left === 'monaco-diff-modified') &&
    (right === 'monaco-diff-original' || right === 'monaco-diff-modified') &&
    left !== right
  )
}

export function doesFloatingWindowMatchMonacoTarget(
  win: InlineChatFloatingWindowState | null,
  target: {
    readonly eligible: {
      readonly hostId: ExecutionHostId
      readonly worktree: string
      readonly surfaceKind: InlineChatSurfaceKind
    }
    readonly request: Pick<ResolveInlineChatFileInput, 'filePath' | 'viewTarget'>
  } | null
): win is InlineChatFloatingWindowState {
  if (!win || !target) {
    return false
  }
  const { eligible, request } = target
  return (
    win.hostId === eligible.hostId &&
    win.worktree === eligible.worktree &&
    normalizeInlineChatFileKeyPath(win.filePath) === request.filePath &&
    areInlineChatViewTargetsEqual(win.viewTarget, request.viewTarget) &&
    !isConflictingDiffSide(win.surfaceKind, eligible.surfaceKind)
  )
}

export function readControlledMonacoActiveAnchorId(
  win: InlineChatFloatingWindowState | null,
  params: {
    readonly relativePath: string
    readonly worktreeId?: string | null
    readonly worktreeSelector?: string | null
    readonly runtimeEnvironmentId?: string | null
    readonly viewTarget?: InlineChatViewTarget | null
    readonly side?: 'original' | 'modified'
    readonly surfaceKind?: InlineChatSurfaceKind
  },
  anchors?: readonly ResolvedInlineAnchor[]
): string | null {
  const winAnchorId = win ? (win.mode === 'thread' ? win.anchorId : win.existingAnchorId) : null
  if (!win || !winAnchorId) {
    return null
  }
  const skipPrWorktreeIdCheck =
    Boolean(params.worktreeId?.startsWith('github-pr:')) && Boolean(params.worktreeSelector)
  if (
    (!skipPrWorktreeIdCheck && params.worktreeId && win.worktreeId !== params.worktreeId) ||
    (params.worktreeSelector &&
      win.worktree !== normalizeInlineChatWorktreeSelector(params.worktreeSelector))
  ) {
    return null
  }
  if (params.runtimeEnvironmentId !== undefined) {
    const expectedHost =
      params.runtimeEnvironmentId === null
        ? LOCAL_EXECUTION_HOST_ID
        : resolveInlineChatCanonicalHostId({
            kind: 'environment',
            environmentId: params.runtimeEnvironmentId
          })
    if (!expectedHost || win.hostId !== expectedHost) {
      return null
    }
  }
  const trimmedPath = params.relativePath.trim()
  if (
    (trimmedPath.length > 0 &&
      normalizeInlineChatFileKeyPath(win.filePath) !==
        normalizeInlineChatFileKeyPath(trimmedPath)) ||
    (params.viewTarget && !areInlineChatViewTargetsEqual(win.viewTarget, params.viewTarget))
  ) {
    return null
  }
  const effectiveSurfaceKind =
    params.surfaceKind ??
    (params.side === 'original'
      ? 'monaco-diff-original'
      : params.side === 'modified'
        ? 'monaco-diff-modified'
        : undefined)
  if (effectiveSurfaceKind && isConflictingDiffSide(win.surfaceKind, effectiveSurfaceKind)) {
    return null
  }
  return !anchors || anchors.some((a) => a.anchorId === winAnchorId) ? winAnchorId : null
}

export function dispatchMonacoBadgeClick(args: {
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
  const storeState = useAppStore.getState()
  const rawWin = storeState.inlineChatFloatingWindow
  const matchingWin = doesFloatingWindowMatchMonacoTarget(rawWin, target) ? rawWin : null
  const picked = pickMonacoLineAnchorTarget(payload.anchors, eligible.hostId, matchingWin)
  if (!picked) {
    return
  }
  const effectiveResolutionKey =
    resolutionKey ??
    (Object.hasOwn(storeState.inlineChatFileResolutions, target.defaultKey)
      ? target.defaultKey
      : Object.hasOwn(storeState.inlineChatFileResolutions, target.includeOtherKey)
        ? target.includeOtherKey
        : target.defaultKey)
  openInlineChatFloatingWindow({
    hostId: eligible.hostId,
    worktree: eligible.worktree,
    worktreeId: eligible.worktreeId,
    fileId: eligible.fileId,
    filePath: eligible.filePath,
    section: eligible.section,
    viewTarget: eligible.viewTarget,
    resolutionKey: effectiveResolutionKey,
    surfaceKind: eligible.surfaceKind,
    anchorId: picked.anchor.anchorId,
    threadId: picked.thread.threadId,
    sessionId: picked.thread.sessionId,
    anchorSnapshot: picked.anchor,
    anchorRect: payload.anchorRect
  })
}
