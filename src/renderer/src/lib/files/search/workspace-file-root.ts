import { useSyncExternalStore } from 'react'
import { parseExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import {
  isPathInsideOrEqual,
  normalizeRuntimePathForComparison
} from '../../../../../shared/file-access/cross-platform-path'
import { FILE_TASK_FOLDER_ROOT_RUNTIME_CAPABILITY } from '../../../../../shared/file-access/files-runtime-capabilities'
import type { Worktree } from '../../../../../shared/worktree/types'
import {
  readCachedRuntimeEnvironmentCapability,
  subscribeRuntimeCompatibilityStatus
} from '@/runtime/rpc/compatibility/runtime-compatibility-cache'

export type WorkspaceFileRootInput = Pick<
  Worktree,
  'path' | 'hostId' | 'runtimeOwnerEnvironmentId' | 'taskFolderRoot' | 'taskFolderMembers'
>

function remoteRuntimeEnvironmentIdForWorktree(
  worktree: Pick<Worktree, 'hostId' | 'runtimeOwnerEnvironmentId'>
): string | null {
  const direct = worktree.runtimeOwnerEnvironmentId?.trim()
  if (direct) {
    return direct
  }
  const parsed = parseExecutionHostId(worktree.hostId)
  return parsed?.kind === 'runtime' ? parsed.environmentId : null
}

function hasValidRemoteTaskFolderRoot(worktree: WorkspaceFileRootInput): boolean {
  const root = worktree.taskFolderRoot
  if (!root || root === worktree.path || !isPathInsideOrEqual(root, worktree.path)) {
    return false
  }
  if (worktree.taskFolderMembers === undefined) {
    return true
  }
  const normalizedCheckout = normalizeRuntimePathForComparison(worktree.path)
  return worktree.taskFolderMembers.some(
    (member) =>
      Boolean(member.checkoutPath) &&
      normalizeRuntimePathForComparison(member.checkoutPath) === normalizedCheckout
  )
}

// Paired hosts resolve file RPCs relative to taskFolderRoot only when both peers negotiate files.task-folder-root.v1.
export function workspaceFileRoot(
  worktree: WorkspaceFileRootInput | null | undefined
): string | null {
  if (!worktree) {
    return null
  }
  const isRemote = Boolean(
    worktree.runtimeOwnerEnvironmentId || (worktree.hostId && worktree.hostId !== 'local')
  )
  if (!isRemote) {
    return worktree.taskFolderRoot ?? worktree.path
  }
  const envId = remoteRuntimeEnvironmentIdForWorktree(worktree)
  if (
    envId &&
    hasValidRemoteTaskFolderRoot(worktree) &&
    readCachedRuntimeEnvironmentCapability(envId, FILE_TASK_FOLDER_ROOT_RUNTIME_CAPABILITY) === true
  ) {
    return worktree.taskFolderRoot!
  }
  return worktree.path
}

/** Reactive wrapper around `workspaceFileRoot` that re-evaluates once a remote host's capabilities arrive. */
export function useWorkspaceFileRoot(
  worktree: WorkspaceFileRootInput | null | undefined
): string | null {
  return useSyncExternalStore(
    subscribeRuntimeCompatibilityStatus,
    () => workspaceFileRoot(worktree),
    () => workspaceFileRoot(worktree)
  )
}
