import { useMemo } from 'react'
import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'
import type { InlineChatViewTarget } from '../../../../shared/inline-chat/inline-chat-types'
import { normalizeInlineChatWorktreeSelector } from '@/runtime/inline-chat/inline-chat-rpc-target'
import {
  buildInlineChatFileResolutionKey,
  normalizeInlineChatFileKeyPath,
  serializeInlineChatViewTargetKey
} from '@/store/slices/inline-chat/inline-chat-store-keys'
import { buildDrawerResolutionRequest } from './inline-chat-drawer-load-coordinator'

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
