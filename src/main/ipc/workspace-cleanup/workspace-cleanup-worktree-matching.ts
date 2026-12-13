import type { ExecutionHostId } from '../../../shared/execution-host/execution-host'
import type { Repo } from '../../../shared/repository/repo-types'
import type { GitWorktreeInfo, Worktree } from '../../../shared/worktree/types'
import { worktreeIdentityKey } from '../../../shared/worktree/id'
import { readWorktreeMetaForHost } from '../../persistence/host-qualified-worktree-meta'
import type { RuntimeStore } from '../../runtime/construction/runtime-store-contract'
import { isWorktreeMetaOwnedByRepo } from '../../workspaces/catalog/worktree-metadata-ownership'
import { mergeWorktree } from '../worktrees/metadata/worktree-metadata-merge'
import { listWorkspaceCleanupFolderWorkspaces } from './workspace-cleanup-folder-workspaces'
import { shouldScanBroadWorkspaceCleanupWorktree } from './workspace-cleanup-scan-eligibility'

export type IdentifiedGitWorktree = {
  gitWorktree: GitWorktreeInfo
  worktreeId: string
}

/** Merge Git/folder worktrees with host-qualified metadata and filter by canonical identity key. */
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
    targetWorktreeIds
  } = args
  // Normalize target keys so slash-style differences on Windows never drop matches.
  const targetWorktreeByKey = targetWorktreeIds
    ? new Map([...targetWorktreeIds].map((id) => [worktreeIdentityKey(id), id]))
    : undefined
  const mergedWorktrees =
    repoIsFolder && includeAllWorkspaces
      ? listWorkspaceCleanupFolderWorkspaces(store, repo, repoOwnerCount)
      : gitWorktrees.map(({ gitWorktree, worktreeId }) => {
          const matchedTargetId = targetWorktreeByKey?.get(worktreeIdentityKey(worktreeId))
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
  // Full-list views filter client-side; age thresholds here would hide workspaces from every view.
  const candidateWorktrees = targetWorktreeByKey
    ? mergedWorktrees.filter((worktree) =>
        targetWorktreeByKey.has(worktreeIdentityKey(worktree.id))
      )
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
