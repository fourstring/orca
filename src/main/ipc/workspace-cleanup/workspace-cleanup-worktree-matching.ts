import type { ExecutionHostId } from '../../../shared/execution-host/execution-host'
import type { Repo } from '../../../shared/repository/repo-types'
import type { GitWorktreeInfo, Worktree } from '../../../shared/worktree/types'
import { readWorktreeMetaForHost } from '../../persistence/host-qualified-worktree-meta'
import type { RuntimeStore } from '../../runtime/construction/runtime-store-contract'
import { isWorktreeMetaOwnedByRepo } from '../../workspaces/catalog/worktree-metadata-ownership'
import { matchWorkspaceCleanupWorktreesToTargets } from '../../workspaces/cleanup/workspace-cleanup-checkout-identity'
import { mergeWorktree } from '../worktrees/metadata/worktree-metadata-merge'
import { listWorkspaceCleanupFolderWorkspaces } from './workspace-cleanup-folder-workspaces'
import { shouldScanBroadWorkspaceCleanupWorktree } from './workspace-cleanup-scan-eligibility'

export type IdentifiedGitWorktree = {
  gitWorktree: GitWorktreeInfo
  worktreeId: string
}

/** Merge Git/folder worktrees with host-qualified metadata and filter by runtime-aware checkout identity. */
export function selectScannedWorkspaceCleanupWorktrees(args: {
  store: RuntimeStore
  repo: Repo
  hostId: ExecutionHostId
  repoOwnerCount: number
  repoIsFolder: boolean
  includeAllWorkspaces: boolean
  scannedAt: number
  gitWorktrees: readonly IdentifiedGitWorktree[]
  targetWorktreeIds?: ReadonlySet<string>
  platform?: NodeJS.Platform
}): { mergedWorktrees: Worktree[]; candidateWorktrees: Worktree[] } {
  const {
    store,
    repo,
    hostId,
    repoOwnerCount,
    repoIsFolder,
    includeAllWorkspaces,
    scannedAt,
    gitWorktrees,
    targetWorktreeIds,
    platform
  } = args
  const identityOptions = { hostId, platform }
  const isFolderList = repoIsFolder && includeAllWorkspaces
  const matchedGitTargets =
    !isFolderList && targetWorktreeIds
      ? matchWorkspaceCleanupWorktreesToTargets(
          gitWorktrees.map((entry) => entry.worktreeId),
          targetWorktreeIds,
          identityOptions
        )
      : undefined
  const mergedWorktrees = isFolderList
    ? listWorkspaceCleanupFolderWorkspaces(store, repo, repoOwnerCount)
    : gitWorktrees.map(({ gitWorktree, worktreeId }) => {
        const matchedTargetId = matchedGitTargets?.get(worktreeId)
        // Host-qualified first: the same repoId::path is a different checkout on each host.
        const hostMeta =
          readWorktreeMetaForHost(store, worktreeId, hostId) ??
          (matchedTargetId && matchedTargetId !== worktreeId
            ? readWorktreeMetaForHost(store, matchedTargetId, hostId)
            : undefined)
        const meta =
          store.getWorktreeMeta(worktreeId) ??
          (matchedTargetId && matchedTargetId !== worktreeId
            ? store.getWorktreeMeta(matchedTargetId)
            : undefined)
        const ownedMeta =
          hostMeta ?? (isWorktreeMetaOwnedByRepo(repo, meta, repoOwnerCount) ? meta : undefined)
        return mergeWorktree(repo.id, gitWorktree, ownedMeta, repo.displayName)
      })
  const matchedTargets = targetWorktreeIds
    ? (matchedGitTargets ??
      matchWorkspaceCleanupWorktreesToTargets(
        mergedWorktrees.map((worktree) => worktree.id),
        targetWorktreeIds,
        identityOptions
      ))
    : undefined
  // Full-list views filter client-side; age thresholds here would hide workspaces from every view.
  const candidateWorktrees = matchedTargets
    ? mergedWorktrees.filter((worktree) => matchedTargets.has(worktree.id))
    : mergedWorktrees.filter((worktree) =>
        shouldScanBroadWorkspaceCleanupWorktree({
          includeAllWorkspaces,
          repoIsFolder,
          worktree,
          scannedAt
        })
      )
  return { mergedWorktrees, candidateWorktrees }
}
