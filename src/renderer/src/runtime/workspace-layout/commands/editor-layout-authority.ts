import {
  resolveOwner,
  runtimeEnvironmentIdForWorkspaceOwner
} from '@/lib/workspace/ownership/resolve-owner'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import {
  isFrameDrawnServerWorkspace,
  isPureClientPartitionFrozenHost
} from '@/runtime/web-session-tabs-sync/frame-drawn/frame-drawn-server-workspace-set'
import {
  parseExecutionHostId,
  toRuntimeExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import {
  findIndexedWorktrees,
  findIndexedDetectedWorktrees
} from '@/lib/workspace/ownership/worktree-runtime-owner-index'
import {
  selectDetectedWorktreesByRepo,
  selectWorktreesByRepo
} from '@/store/workspaces/catalog/workspace-record-fields'
import { getRepoIdFromWorktreeId } from '../../../../../shared/worktree/id'
import {
  hasVerifiedLegacyLayout,
  serverLayoutApplyRoute,
  type ServerLayoutApplyRoute
} from '../server/server-layout-apply-routes'

type LayoutAuthority =
  | { kind: 'local' | 'legacyMirror' | 'unavailable' }
  | { kind: 'server'; route: ServerLayoutApplyRoute }

function mainOnlyTwin(
  state: Parameters<typeof resolveOwner>[0],
  workspaceId: string,
  file?: OpenFile
): boolean {
  if (
    (state.activeWorktreeId === workspaceId && state.activeWorkspaceExecutionHostId) ||
    state.restoredRuntimeHostIdByWorkspaceSessionKey?.[workspaceId]?.startsWith('runtime:') ||
    file?.runtimeEnvironmentId ||
    file?.operationProvenance?.generation.route.runtimeEnvironmentId
  ) {
    return false
  }
  const known = findIndexedWorktrees(selectWorktreesByRepo(state), workspaceId)
  const detected = findIndexedDetectedWorktrees(selectDetectedWorktreesByRepo(state), workspaceId)
  const hosts = new Set(known.map((row) => row.hostId))
  if (
    !hosts.has('local') ||
    hosts.size < 2 ||
    [...known, ...detected].some((row) => !hosts.has(row.hostId) || row.runtimeOwnerEnvironmentId)
  ) {
    return false
  }
  const repos =
    state.repos?.filter((repo) => repo.id === getRepoIdFromWorktreeId(workspaceId)) ?? []
  if (repos.some((repo) => !repo.executionHostId || !hosts.has(repo.executionHostId))) {
    return false
  }
  for (const hostId of hosts) {
    const host = parseExecutionHostId(hostId)
    if (
      !host ||
      host.kind === 'runtime' ||
      !repos.some(
        (repo) =>
          repo.executionHostId === host.id &&
          (!repo.connectionId || (host.kind === 'ssh' && repo.connectionId === host.targetId))
      )
    ) {
      return false
    }
    const match = resolveOwner(state, { workspaceId, hostId: host.id })
    if (
      match.kind !== 'resolved' ||
      match.owner.endpoint.kind !== 'self' ||
      match.owner.at !== host.id
    ) {
      return false
    }
  }
  return true
}

export function resolveLayoutAuthority(
  state: Parameters<typeof runtimeEnvironmentIdForWorkspaceOwner>[0],
  worktreeId: string,
  file?: OpenFile
): LayoutAuthority {
  const owner = runtimeEnvironmentIdForWorkspaceOwner(state, { workspaceId: worktreeId })
  if (owner.kind !== 'resolved') {
    if (mainOnlyTwin(state, worktreeId, file)) {
      return { kind: 'local' }
    }
    const environmentId = file?.worktreeId === worktreeId ? file.runtimeEnvironmentId : null
    if (environmentId && hasVerifiedLegacyLayout(environmentId)) {
      const hostId = toRuntimeExecutionHostId(environmentId)
      const exact = resolveOwner(state, { workspaceId: worktreeId, hostId })
      if (
        exact.kind === 'resolved' &&
        exact.owner.endpoint.kind === 'environment' &&
        exact.owner.endpoint.environmentId === environmentId &&
        !isPureClientPartitionFrozenHost(hostId)
      ) {
        return { kind: 'legacyMirror' }
      }
    }
    return { kind: 'unavailable' }
  }
  const environmentId = owner.environmentId
  if (
    file?.worktreeId === worktreeId &&
    file.runtimeEnvironmentId !== undefined &&
    file.runtimeEnvironmentId !== environmentId
  ) {
    return { kind: 'unavailable' }
  }
  if (!environmentId) {
    return { kind: 'local' }
  }
  const route = serverLayoutApplyRoute(environmentId, worktreeId)
  if (route) {
    return route.editorServer ? { kind: 'server', route } : { kind: 'unavailable' }
  }
  if (
    isFrameDrawnServerWorkspace(environmentId, worktreeId) ||
    isPureClientPartitionFrozenHost(toRuntimeExecutionHostId(environmentId)) ||
    !hasVerifiedLegacyLayout(environmentId)
  ) {
    return { kind: 'unavailable' }
  }
  return { kind: 'legacyMirror' }
}
