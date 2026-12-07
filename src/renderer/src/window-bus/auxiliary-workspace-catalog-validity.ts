import * as execHost from '../../../shared/execution-host/execution-host'
import type * as winTypes from '../../../shared/multi-window/window-descriptor-types'
import { FLOATING_TERMINAL_WORKTREE_ID } from '../../../shared/workspace/identity/floating-workspace-id'
import {
  folderWorkspaceKey,
  parseWorkspaceKey
} from '../../../shared/workspace/identity/workspace-scope'
import { getRepoIdFromWorktreeId } from '../../../shared/worktree/id'
import type { AppState } from '@/store/types'
import * as wsRecords from '@/store/workspaces/catalog/workspace-record-fields'

function isPinnedWorkspaceStillUnverified(
  state: AppState,
  pinnedId: string,
  rawPinnedHost: string | null,
  validExecutionHostIds: ReadonlySet<string>
): boolean {
  const parsed = execHost.parseExecutionHostId(rawPinnedHost ?? execHost.LOCAL_EXECUTION_HOST_ID)
  const hostId = parsed?.id ?? execHost.LOCAL_EXECUTION_HOST_ID
  if (!validExecutionHostIds.has(hostId)) {
    return false
  }
  const hostRepos = state.repos.filter((r) => execHost.getRepoExecutionHostId(r) === hostId)
  if (parseWorkspaceKey(pinnedId)?.type === 'folder' || !pinnedId.includes('::')) {
    return hostId !== execHost.LOCAL_EXECUTION_HOST_ID && hostRepos.length === 0
  }
  const repoId = getRepoIdFromWorktreeId(pinnedId)
  const repoLoaded = hostRepos.some((r) => r.id === repoId)
  if (!repoLoaded) {
    return hostId !== execHost.LOCAL_EXECUTION_HOST_ID && hostRepos.length === 0
  }
  return wsRecords.selectDetectedWorktreesByRepo(state)[repoId]?.authoritative !== true
}

export function collectValidAuxiliaryCatalogIds(
  state: AppState,
  binding: winTypes.AuxiliaryWorkspaceBinding,
  candidateHosts: readonly (string | null)[]
): {
  validWorktreeIds: Set<string>
  validExecutionHostIds: Set<string>
} {
  const validWorktreeIds = new Set<string>([FLOATING_TERMINAL_WORKTREE_ID])
  Object.values(wsRecords.selectWorktreesByRepo(state)).forEach((list) =>
    list.forEach((w) => validWorktreeIds.add(w.id))
  )
  Object.values(wsRecords.selectDetectedWorktreesByRepo(state)).forEach((entry) =>
    entry.worktrees.forEach((w) => validWorktreeIds.add(w.id))
  )
  wsRecords.selectFolderWorkspaces(state).forEach((f) => {
    validWorktreeIds.add(f.id)
    validWorktreeIds.add(folderWorkspaceKey(f.id))
  })
  const validExecutionHostIds = new Set<string>([execHost.LOCAL_EXECUTION_HOST_ID])
  state.repos.forEach((repo) => validExecutionHostIds.add(execHost.getRepoExecutionHostId(repo)))
  for (const raw of candidateHosts) {
    const p = raw ? execHost.parseExecutionHostId(raw) : null
    const ok =
      p?.kind === 'local' ||
      (p?.kind === 'ssh'
        ? !state.removedSshTargetLabels.has(p.targetId) &&
          (!state.sshTargetsHydrated || state.sshTargetLabels.has(p.targetId))
        : p?.kind === 'runtime' &&
          !state.removedRuntimeEnvironmentIds.has(p.environmentId) &&
          (!state.runtimeEnvironmentCatalogHydrated ||
            state.runtimeEnvironments.some((env) => env.id === p.environmentId)))
    if (ok && raw && p) {
      validExecutionHostIds.add(raw)
      validExecutionHostIds.add(p.id)
    }
  }
  if (
    binding.mode === 'pin' &&
    !validWorktreeIds.has(binding.worktreeId) &&
    isPinnedWorkspaceStillUnverified(
      state,
      binding.worktreeId,
      binding.executionHostId,
      validExecutionHostIds
    )
  ) {
    validWorktreeIds.add(binding.worktreeId)
  }
  return { validWorktreeIds, validExecutionHostIds }
}

export function hasAuxiliaryCatalogChanged(s: AppState, p: AppState): boolean {
  return (
    s.workspaceSessionReady !== p.workspaceSessionReady ||
    s.startupWorktreeRefreshCompleted !== p.startupWorktreeRefreshCompleted ||
    s.repos !== p.repos ||
    s.sshTargetLabels !== p.sshTargetLabels ||
    s.removedSshTargetLabels !== p.removedSshTargetLabels ||
    s.sshTargetsHydrated !== p.sshTargetsHydrated ||
    s.runtimeEnvironments !== p.runtimeEnvironments ||
    s.removedRuntimeEnvironmentIds !== p.removedRuntimeEnvironmentIds ||
    s.runtimeEnvironmentCatalogHydrated !== p.runtimeEnvironmentCatalogHydrated ||
    wsRecords.selectWorktreesByRepo(s) !== wsRecords.selectWorktreesByRepo(p) ||
    wsRecords.selectDetectedWorktreesByRepo(s) !== wsRecords.selectDetectedWorktreesByRepo(p) ||
    wsRecords.selectFolderWorkspaces(s) !== wsRecords.selectFolderWorkspaces(p)
  )
}
