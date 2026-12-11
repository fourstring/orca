import {
  LOCAL_EXECUTION_HOST_ID,
  canonicalExecutionHostId,
  type ExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import type { InlineChatViewTarget } from '../../../../../shared/inline-chat/inline-chat-types'
import { getRuntimeTargetForFileOwner } from '@/lib/files/access/file-owner-runtime-target'
import { resolveOwner } from '@/lib/workspace/ownership/resolve-owner'
import type { WorktreeOperationRouteState } from '@/lib/workspace/ownership/worktree-operation-route'
import {
  normalizeInlineChatWorktreeSelector,
  resolveInlineChatCanonicalHostId
} from '@/runtime/inline-chat/inline-chat-rpc-target'

export type InlineChatFileResolutionKeyInput = {
  hostId?: ExecutionHostId | null
  worktree: string
  filePath: string
  viewTarget: InlineChatViewTarget
  workingTreeOldPath?: string
  includeNonAncestorUnanchored?: boolean
}

function hostKeyPart(hostId?: ExecutionHostId | null): string {
  if (hostId === undefined || hostId === null) {
    return LOCAL_EXECUTION_HOST_ID
  }
  return resolveInlineChatCanonicalHostId(hostId) ?? canonicalExecutionHostId(hostId) ?? hostId
}

export function normalizeInlineChatFileKeyPath(filePath: string): string {
  return filePath.replaceAll('\\', '/')
}

export function serializeInlineChatViewTargetKey(viewTarget: InlineChatViewTarget): string {
  switch (viewTarget.kind) {
    case 'commit':
      return `commit:${viewTarget.commitSha}`
    case 'index':
      return `index:${viewTarget.headSha ?? 'unborn'}`
    case 'working-tree':
      return `working-tree:${viewTarget.headSha ?? 'unborn'}`
    case 'folder':
      return 'folder'
  }
}

export function buildInlineChatFileResolutionKey(input: InlineChatFileResolutionKeyInput): string {
  const hostId = hostKeyPart(input.hostId)
  const worktree = normalizeInlineChatWorktreeSelector(input.worktree)
  const filePath = normalizeInlineChatFileKeyPath(input.filePath)
  const viewKey = serializeInlineChatViewTargetKey(input.viewTarget)
  const oldPath = input.workingTreeOldPath
    ? normalizeInlineChatFileKeyPath(input.workingTreeOldPath)
    : ''
  const includeOther = input.includeNonAncestorUnanchored === true ? '1' : '0'
  return `${hostId}\0${worktree}\0${filePath}\0${viewKey}\0${oldPath}\0${includeOther}`
}

export function buildInlineChatRepoSubscriptionKey(
  hostId: ExecutionHostId | null | undefined,
  repoCommonDirKey: string
): string {
  return `${hostKeyPart(hostId)}\0${repoCommonDirKey}`
}

/** Resolve the canonical execution host id for an open file/worktree, or null when unroutable or unresolved. */
export function resolveInlineChatHostIdForFileOwner(
  state: WorktreeOperationRouteState,
  worktreeId: string | null | undefined,
  runtimeEnvironmentId?: string | null
): ExecutionHostId | null {
  const target = getRuntimeTargetForFileOwner(state, worktreeId, runtimeEnvironmentId)
  if (!target) {
    return null
  }
  const canonicalHostId = resolveInlineChatCanonicalHostId(target)
  if (!canonicalHostId) {
    return null
  }
  if (worktreeId) {
    const owner = resolveOwner(
      state,
      target.kind === 'environment'
        ? { workspaceId: worktreeId, hostId: canonicalHostId }
        : { workspaceId: worktreeId }
    )
    if (owner.kind === 'ambiguous') {
      return null
    }
    if (owner.kind === 'resolved' && owner.owner.at !== LOCAL_EXECUTION_HOST_ID) {
      return null
    }
  }
  return canonicalHostId
}
