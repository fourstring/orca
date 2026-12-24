import {
  parseRoutableExecutionHostId,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import { isRuntimeHostContactRevoked } from '../../../../shared/remote-runtime/host-status/runtime-host-status'
import { parseWorkspaceKey } from '../../../../shared/workspace/identity/workspace-scope'
import { repoCatalogCoversWorktree, splitWorktreeId } from '../../../../shared/worktree/id'
import { getDeleteStateForWorktreeHost } from '@/components/sidebar/workspace-actions/deletion/worktree-delete-state-host-match'
import { getFixedWorkspaceOperationRoute } from '@/lib/workspace/ownership/fixed-workspace-operation-route'
import {
  findFolderWorkspaceOwner,
  getExecutionHostIdForFolderWorkspace
} from '@/lib/workspace/ownership/folder-workspace-runtime-owner'
import { findIndexedRepoOwnerForHost } from '@/lib/workspace/ownership/repo-owner-index'
import {
  getRuntimeTargetHostId,
  ipcOrRuntimeTargetForHostId
} from '@/runtime/rpc/targets/runtime-client-target'
import { isRemovedRuntimeEnvironmentId } from '@/store/host-catalog/removed-runtime-host-rows'
import { getAuthoritativelyRemovedWorktreeIds } from '@/store/slices/worktrees/listing/authoritative-worktree-removal-memory'
import { findKnownWorktreeById } from '@/store/slices/worktrees/listing/detected-worktree-meta'
import { worktreeCatalogConfirmsAbsence } from '@/store/slices/worktrees/listing/worktree-catalog-absence'
import { worktreeCatalogVersionKey } from '@/store/slices/worktrees/listing/worktree-catalog-version-state'
import { workspaceCatalogConfirmsAbsence } from '@/store/workspaces/catalog/workspace-catalog-absence'
import type { AppState } from '@/store/types'

export type DiscoveryDisplayTarget = {
  readonly hostId: ExecutionHostId
  readonly workspaceKey: string
}

export function catalogHostKeyFor(hostId: ExecutionHostId): ExecutionHostId | null {
  const target = ipcOrRuntimeTargetForHostId(hostId)
  return target ? getRuntimeTargetHostId(target) : null
}

export function isRuntimeHostUnavailable(state: AppState, hostId: ExecutionHostId): boolean {
  const parsedHost = parseRoutableExecutionHostId(hostId)
  return (
    parsedHost?.kind === 'runtime' &&
    (isRemovedRuntimeEnvironmentId(parsedHost.environmentId, state.removedRuntimeEnvironmentIds) ||
      isRuntimeHostContactRevoked(
        state.runtimeStatusByEnvironmentId?.get(parsedHost.environmentId)
      ))
  )
}

export function hasOwnedFolderWorkspaceOnHost(
  state: AppState,
  folderWorkspaceId: string,
  hostId: ExecutionHostId
): boolean {
  const owner = findFolderWorkspaceOwner(state, folderWorkspaceId, hostId)
  return Boolean(
    owner && getExecutionHostIdForFolderWorkspace(state, folderWorkspaceId, hostId) === hostId
  )
}

export function isWorkspaceActiveOnHost(state: AppState, display: DiscoveryDisplayTarget): boolean {
  return (
    state.activeWorktreeId === display.workspaceKey &&
    state.activeView === 'terminal' &&
    (!state.activeWorkspaceExecutionHostId ||
      state.activeWorkspaceExecutionHostId === display.hostId)
  )
}

/** True when the target workspace needs activation and startup catalog discovery has not settled yet. */
export function shouldWaitForWorkspaceDiscovery(
  state: AppState,
  display: DiscoveryDisplayTarget
): boolean {
  const { workspaceKey, hostId } = display
  if (isWorkspaceActiveOnHost(state, display) || state.startupWorktreeRefreshCompleted !== false) {
    return false
  }
  const parsedHost = parseRoutableExecutionHostId(hostId)
  if (
    !parsedHost ||
    getFixedWorkspaceOperationRoute(workspaceKey) !== null ||
    isRuntimeHostUnavailable(state, hostId)
  ) {
    return false
  }
  const scope = parseWorkspaceKey(workspaceKey)
  if (scope?.type === 'folder') {
    if (hasOwnedFolderWorkspaceOnHost(state, scope.folderWorkspaceId, hostId)) {
      return false
    }
    return !(
      state.folderWorkspaceCatalogByHost &&
      workspaceCatalogConfirmsAbsence(state, workspaceKey, hostId)
    )
  }
  const parsedWorktree = splitWorktreeId(workspaceKey)
  if (
    !parsedWorktree?.repoId ||
    !parsedWorktree.worktreePath ||
    findKnownWorktreeById(state, workspaceKey, hostId) ||
    getAuthoritativelyRemovedWorktreeIds(hostId)?.has(workspaceKey) ||
    getDeleteStateForWorktreeHost({ id: workspaceKey, hostId }, state.deleteStateByWorktreeId ?? {})
      ?.isDeleting
  ) {
    return false
  }
  if (
    Array.isArray(state.runtimeEnvironments) &&
    state.worktreeCatalogAuthorityByRepoHost?.[
      worktreeCatalogVersionKey(parsedWorktree.repoId, hostId)
    ] &&
    worktreeCatalogConfirmsAbsence(state, workspaceKey, hostId)
  ) {
    return false
  }
  const hostRepo = findIndexedRepoOwnerForHost(state.repos, parsedWorktree.repoId, hostId)
  if (hostRepo) {
    return repoCatalogCoversWorktree(hostRepo, workspaceKey)
  }
  const catalogHost = catalogHostKeyFor(hostId)
  return Boolean(catalogHost && !state.repoCatalogByHost?.[catalogHost])
}

/**
 * Kickstart a targeted single-host fetch for paired workspaces so cold tab windows do not wait
 * behind unrelated repos or an offline peer server during startup refresh.
 */
export function tryKickstartWorkspaceDiscovery(
  getState: () => AppState,
  display: DiscoveryDisplayTarget,
  state: AppState
): boolean {
  const parsedHost = parseRoutableExecutionHostId(display.hostId)
  if (parsedHost?.kind !== 'runtime' || isRuntimeHostUnavailable(state, display.hostId)) {
    return false
  }
  const scope = parseWorkspaceKey(display.workspaceKey)
  if (scope?.type === 'folder') {
    const envReady = state.runtimeEnvironments?.some((env) => env.id === parsedHost.environmentId)
    if (!envReady) {
      return false
    }
    const fetchGroups = state.fetchProjectGroups
    const fetchFolders = state.fetchFolderWorkspaces
    if (typeof fetchGroups !== 'function' && typeof fetchFolders !== 'function') {
      return false
    }
    const environmentId = parsedHost.environmentId
    void Promise.resolve(fetchGroups?.({ runtimeEnvironmentId: environmentId }))
      .then(() => getState().fetchFolderWorkspaces?.({ runtimeEnvironmentId: environmentId }))
      .catch(() => {})
    return true
  }
  const parsedWorktree = splitWorktreeId(display.workspaceKey)
  if (!parsedWorktree?.repoId || !parsedWorktree.worktreePath) {
    return false
  }
  if (!findIndexedRepoOwnerForHost(state.repos, parsedWorktree.repoId, display.hostId)) {
    return false
  }
  if (typeof state.fetchWorktrees !== 'function') {
    return false
  }
  void Promise.resolve(
    state.fetchWorktrees(parsedWorktree.repoId, {
      executionHostId: display.hostId,
      suppressRemoteLineageRefresh: true
    })
  ).catch(() => {})
  return true
}
