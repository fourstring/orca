import type { WorktreeSlice } from '../worktree-slice-contract'
import { isStaleWorktreeCatalogPublication } from './worktree-catalog-version-state'
import type { WorktreeSliceGet, WorktreeSliceSet } from './worktree-slice-types'
import {
  getRepoExecutionHostId,
  parseExecutionHostId
} from '../../../../../../shared/execution-host/execution-host'
import type { Repo } from '../../../../../../shared/repository/repo-types'
import { splitWorktreeId } from '../../../../../../shared/worktree/id'
import { currentWindowWorkspaceRef } from '@/lib/workspace/ownership/window-ownership-client'
import { getCurrentDirectSshAuthority } from './direct-ssh-authority'
import { getRepoKind } from '../../../../../../shared/repository/repo-kind'
import { listDetectedWorktreesForRepoCoalesced } from './detected-worktree-refresh'
import { getProjectHostSetupForRepoHost } from './worktree-host-ownership'
import { getKnownWorktreeIdsForPurge } from './worktree-purge-ids'
import { fetchKnownSshWorktreesForRepo } from './known-ssh-worktree-fetch'
import { mergeFetchedWorktrees } from './fetched-worktree-merge'
import { listingMetadataCoverage } from './workspace-metadata-coverage'
import { notifyRuntimeScopeForbiddenIfNeeded } from './runtime-scope-forbidden-toast'
import { createStartupWorktreeBatch, mapReposForWorktreeRefresh } from './worktree-refresh-pool'
import {
  selectDetectedWorktreesByRepo,
  selectWorktreesByRepo
} from '../../../workspaces/catalog/workspace-record-fields'
import { purgeHydratedWorktrees } from './hydrated-worktree-purge'
import type { WorktreeRefreshResult } from './worktree-refresh-result'

function prioritizeClaimedWindowRepo(repos: readonly Repo[]): readonly Repo[] {
  const claimed = currentWindowWorkspaceRef()
  if (!claimed || repos.length < 2) {
    return repos
  }
  const parsed = splitWorktreeId(claimed.workspaceKey)
  if (!parsed?.repoId) {
    return repos
  }
  const index = repos.findIndex(
    (repo) => repo.id === parsed.repoId && getRepoExecutionHostId(repo) === claimed.hostId
  )
  return index > 0 ? [repos[index], ...repos.slice(0, index), ...repos.slice(index + 1)] : repos
}

export function createFetchAllWorktrees(
  set: WorktreeSliceSet,
  get: WorktreeSliceGet
): WorktreeSlice['fetchAllWorktrees'] {
  return async (options) => {
    const filteredRepos = options?.visibilityOwnerHostId
      ? get().repos.filter((repo) => {
          const repoHost = parseExecutionHostId(getRepoExecutionHostId(repo))
          const ownerHost = parseExecutionHostId(options.visibilityOwnerHostId)
          return ownerHost?.kind === 'runtime'
            ? repoHost?.kind === 'runtime' && repoHost.environmentId === ownerHost.environmentId
            : repoHost?.kind !== 'runtime'
        })
      : get().repos
    const repos = prioritizeClaimedWindowRepo(filteredRepos)
    const purgeRemovedWorktrees = get().hasHydratedWorktreePurge || !!options?.visibilityOwnerHostId
    const waitForStartupBatch =
      options?.hydrationPurge === 'defer' ? createStartupWorktreeBatch(repos.length) : undefined
    const results = await mapReposForWorktreeRefresh(
      repos,
      async (repo): Promise<WorktreeRefreshResult> => {
        const hostId = getRepoExecutionHostId(repo)
        const failed = { repoId: repo.id, hostId, refresh: null }
        try {
          const requestStartedState = get()
          const requestStartedWorktrees = selectWorktreesByRepo(requestStartedState)[repo.id]
          const requestStartedDetectedWorktrees =
            selectDetectedWorktreesByRepo(requestStartedState)[repo.id]?.worktrees
          const setup = getProjectHostSetupForRepoHost(requestStartedState, repo.id, hostId)
          const parsedHost = parseExecutionHostId(hostId)
          const directSshAuthority =
            parsedHost?.kind === 'ssh'
              ? (getCurrentDirectSshAuthority(requestStartedState, hostId) ?? undefined)
              : undefined
          if (parsedHost?.kind === 'ssh' && !directSshAuthority) {
            await fetchKnownSshWorktreesForRepo(set, repo.id, parsedHost.id)
            return failed
          }
          const repoKind = getRepoKind(repo)
          const refresh = await listDetectedWorktreesForRepoCoalesced(repo.id, {
            executionHostId: hostId,
            repoKind,
            waitForStartupBatch:
              requestStartedWorktrees === undefined ? waitForStartupBatch : undefined,
            reuseRecentCompatibilityFailure: true,
            directSshAuthority,
            connectionId: repo.connectionId,
            knownWorktreeIds: getKnownWorktreeIdsForPurge(requestStartedState, repo.id, hostId),
            isStaleCatalogPublication: (result) =>
              isStaleWorktreeCatalogPublication(
                get(),
                repo.id,
                hostId,
                result.catalogVersion,
                result.repoKind ?? repoKind
              )
          })
          if (refresh.status !== 'admitted') {
            return failed
          }
          const metadata = listingMetadataCoverage(get(), repo.id, hostId, refresh)
          const outcome = mergeFetchedWorktrees(set, get, {
            repoId: repo.id,
            hostId,
            ownerWasMissingAtStart: false,
            requestStartedWorktrees,
            requestStartedDetectedWorktrees,
            setup,
            refresh: metadata.refresh,
            purgeRemovedWorktrees
          })
          if (outcome === 'applied') {
            metadata.settle((id, fetchOptions) => get().fetchWorktrees(id, fetchOptions))
          }
          return outcome === 'applied' ? { repoId: repo.id, hostId, refresh } : failed
        } catch (err) {
          if (!notifyRuntimeScopeForbiddenIfNeeded(err)) {
            console.error(`Failed to fetch worktrees for repo ${repo.id}:`, err)
          }
          return failed
        }
      }
    )
    if (!options?.visibilityOwnerHostId && options?.hydrationPurge !== 'defer') {
      purgeHydratedWorktrees(set, get, results)
    }
    return results
  }
}
