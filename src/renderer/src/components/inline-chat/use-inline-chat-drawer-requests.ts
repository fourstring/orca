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

  const primaryRequest = useMemo(
    () =>
      buildDrawerResolutionRequest({
        hostId,
        worktree: normalizedWorktree,
        filePath: normalizedFilePath,
        viewTarget: primaryViewTarget,
        workingTreeOldPath: normalizedWorkingTreeOldPath,
        includeNonAncestorUnanchored: includeOtherBranches
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- primaryViewTargetKey captures structural value equality
    [
      hostId,
      includeOtherBranches,
      normalizedFilePath,
      normalizedWorkingTreeOldPath,
      normalizedWorktree,
      primaryViewTargetKey
    ]
  )
  const originalRequest = useMemo(
    () =>
      originalViewTarget
        ? buildDrawerResolutionRequest({
            hostId,
            worktree: normalizedWorktree,
            filePath: normalizedOriginalFilePath ?? normalizedFilePath,
            viewTarget: originalViewTarget,
            workingTreeOldPath: normalizedOriginalWorkingTreeOldPath,
            includeNonAncestorUnanchored: includeOtherBranches
          })
        : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- originalViewTargetKey captures structural value equality
    [
      hostId,
      includeOtherBranches,
      normalizedFilePath,
      normalizedOriginalFilePath,
      normalizedOriginalWorkingTreeOldPath,
      normalizedWorktree,
      originalViewTargetKey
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
