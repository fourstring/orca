import { notifyWorkspaceOwnershipGone } from '../../window-ownership-item-gone'
import type { PersistedState } from '../../../../shared/orca-profiles/persisted-state-types'
import type { WorkspaceSessionState } from '../../../../shared/workspace-session/workspace-session-state-types'
import {
  LOCAL_EXECUTION_HOST_ID,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import type { HostWorktreeTarget } from '../../../../shared/worktree/host-qualified-identity'
import { getDefaultWorkspaceSession } from '../../../../shared/orca-profiles/constants'
import {
  readTerminalScrollbackSnapshot,
  statTerminalScrollbackSnapshotSize
} from '../../../pty/scrollback/terminal-scrollback-snapshot-nonblocking-reads'
import { snapshotReadPaths } from '../../../pty/scrollback/terminal-scrollback-snapshots'
import { findWorktreeIdForTab } from '../../restoring-sessions/pane-identity-migration'
import {
  invalidateLocalWorktreeMetadataPruneInputs,
  invalidateLocalWorktreeMetadataPruneInputsForOwners
} from '../../../workspaces/catalog/local-worktree-metadata-prune-gate'
import {
  removeWorkspaceSessionOwners,
  type WorkspaceSessionOwnerRemovalOptions
} from '../../restoring-sessions/session-owner-removal'
import type { StoreRuntimeState } from '../store-runtime-state'
import { storePartitionSession } from './teammate-tab-list-stamp'
import { forgetHeldLayouts, forgetHeldWorktrees } from './held-layouts'
import {
  filterRemovablePartitionOwners,
  groupTargetsBySessionPartition,
  normalizeHostWorkspaceSessionWrite,
  noteRuntimeTopologyChangesForOwners
} from './session-host-partition-removal'
import { WORKSPACE_SESSION_DOMAINS } from '../../workspace-session-domains'
import {
  pruneMissingLocalWorktreeSessionsForRepo as pruneMissingLocalWorktreeSessions,
  selectLocalWorktreeSessionOwnersForRepo,
  selectRemovableLocalWorktreeSessionOwners
} from '../../tracking-repos/missing-local-worktree-session-pruning'
import type { NativeLocalWorktreeMetadataScanExpectation } from '../../tracking-repos/local-worktree-metadata-scan-expectation'
import { type WriteSchedulingOperations, scheduleSave } from '../profile-writing/write-scheduling'
import type { WrittenWorkspaceScope } from './workspace-session-write-listeners'
import type { TerminalBindingRecoveryOperations } from '../terminal-bindings/terminal-binding-recovery'
import {
  isExecutionHostPartition,
  savedSessionPartitionIds,
  type WorkspaceSessionPartitionId
} from '../../../../shared/workspace-session/teammate-homes-session-partition'
import { FLOATING_TERMINAL_WORKTREE_ID } from '../../../../shared/workspace/identity/floating-workspace-id'
import { noteSlicedSessionPatch } from '../../../../shared/workspace-layout/persistence/workspace-layout-session-refs-cache'
import { resolveHostId } from './session-host-partition-reads'
import {
  buildPrunedLocalWorktreeSaveScope,
  notePurgedOwnerSessionPatch,
  prepareRescuedRemovalContext,
  type RescuePurgedDraftsRuntime
} from './rescue-purged-workspace-dirty-drafts'

export {
  partitionOwnsWorktreeTabs,
  resolveHostId,
  withRequiredWorkspaceSessionMaps
} from './session-host-partition-reads'

type SessionHostPartitionOperationsRuntime = Pick<
  StoreRuntimeState,
  'state' | 'terminalScrollbackSnapshotStorage' | 'heldLayouts'
> &
  RescuePurgedDraftsRuntime

const sessionHostPartitionOperationsContext = Symbol('SessionHostPartitionOperations')
type SessionHostPartitionOperationsContext = {
  runtime: SessionHostPartitionOperationsRuntime
  scheduling: WriteSchedulingOperations
  bindingRecovery: TerminalBindingRecoveryOperations
}

export class SessionHostPartitionOperations {
  readonly [sessionHostPartitionOperationsContext]: SessionHostPartitionOperationsContext

  constructor(
    runtime: SessionHostPartitionOperationsRuntime,
    scheduling: WriteSchedulingOperations,
    bindingRecovery: TerminalBindingRecoveryOperations
  ) {
    this[sessionHostPartitionOperationsContext] = {
      runtime,
      scheduling,
      bindingRecovery
    }
  }

  getWorkspaceSession(hostId?: string | null): PersistedState['workspaceSession'] {
    const resolved = resolveHostId(hostId)
    const { state } = this[sessionHostPartitionOperationsContext].runtime
    return (
      (resolved === LOCAL_EXECUTION_HOST_ID
        ? state.workspaceSession
        : state.workspaceSessionsByHostId?.[resolved]) ?? getDefaultWorkspaceSession()
    )
  }

  /** Whether a partition is saved for this host (local always is), without listing them all. */
  hasWorkspaceSessionHost(hostId?: string | null): boolean {
    return hasPersistedWorkspaceSession(this, resolveHostId(hostId))
  }

  /** The machines with a saved partition, to enumerate hosts; the teammates' partition is none. */
  getWorkspaceSessionHostIds(): ExecutionHostId[] {
    return this.getAllWorkspaceSessionPartitionIds().filter(isExecutionHostPartition)
  }

  /** Every saved partition, for persistence, topology, hydration and removal. */
  getAllWorkspaceSessionPartitionIds(): WorkspaceSessionPartitionId[] {
    const { state } = this[sessionHostPartitionOperationsContext].runtime
    return savedSessionPartitionIds(state.workspaceSessionsByHostId)
  }

  handBackDowngradedRuntimeSession(hostId: ExecutionHostId, session: WorkspaceSessionState): void {
    if (hostId !== LOCAL_EXECUTION_HOST_ID) {
      setHostWorkspaceSession(this, hostId, { ...this.getWorkspaceSession(hostId), ...session })
    }
  }

  removeWorkspaceSessionHost(hostId: ExecutionHostId): void {
    const runtime = this[sessionHostPartitionOperationsContext].runtime
    const partitions = runtime.state.workspaceSessionsByHostId
    if (hostId === LOCAL_EXECUTION_HOST_ID || partitions?.[hostId] === undefined) {
      return
    }
    const { [hostId]: _removed, ...remaining } = partitions
    runtime.state.workspaceSessionsByHostId = remaining
    forgetHeldLayouts(runtime, (heldHostId) => heldHostId === hostId)
    invalidateLocalWorktreeMetadataPruneInputs('session-host-removed')
    scheduleSave(
      this[sessionHostPartitionOperationsContext].scheduling,
      ['workspaceSessionsByHostId'],
      hostId
    )
  }

  readTerminalScrollbackSnapshotAsync(ref: string): Promise<string | null> {
    return readTerminalScrollbackSnapshot(ref, snapshotStorageOf(this))
  }

  statTerminalScrollbackSnapshotSize(ref: string): Promise<number | null> {
    return statTerminalScrollbackSnapshotSize(ref, snapshotStorageOf(this))
  }

  getTerminalScrollbackSnapshotReadPaths(ref: string): string[] {
    return snapshotReadPaths(ref, snapshotStorageOf(this))
  }

  getWorktreeIdForTab(tabId: string): string | undefined {
    return findWorktreeIdForTab(this.getWorkspaceSession(), tabId)
  }

  removeWorkspaceSessionStateForWorktree(
    target: HostWorktreeTarget,
    options: { advanceTerminalTopologyRevision?: boolean } = {}
  ): void {
    this.removeWorkspaceSessionStateForWorktrees([target], options)
  }

  removeWorkspaceSessionStateForWorktrees(
    targets: readonly HostWorktreeTarget[],
    options: { advanceTerminalTopologyRevision?: boolean; rescueDirtyDrafts?: boolean } = {}
  ): void {
    if (targets.length === 0) {
      return
    }
    for (const [resolved, ownerKeys] of groupTargetsBySessionPartition(targets)) {
      removeWorkspaceSessionOwnersInPartition(this, ownerKeys, resolved, options)
    }
    for (const target of targets) {
      notifyWorkspaceOwnershipGone(target.hostId, target.id)
    }
  }

  /** Candidates for the post-scan cleanup, filtered before any path probe. */
  selectRemovableLocalWorktreeSessionOwnersForRepo(repoId: string): string[] {
    const { state } = this[sessionHostPartitionOperationsContext].runtime
    return selectRemovableLocalWorktreeSessionOwners(
      state,
      repoId,
      selectLocalWorktreeSessionOwnersForRepo(state.workspaceSession, repoId)
    )
  }

  /** Drops local saved session state of worktrees a scan no longer lists and whose folders are gone. */
  pruneMissingLocalWorktreeSessionsForRepo(
    scan: NativeLocalWorktreeMetadataScanExpectation,
    missingWorktreeIds: readonly string[]
  ): string[] {
    const context = this[sessionHostPartitionOperationsContext]
    const before = context.runtime.state.workspaceSession
    const removed = pruneMissingLocalWorktreeSessions(
      context.runtime.state,
      scan,
      missingWorktreeIds
    )
    if (removed.length > 0) {
      forgetHeldWorktrees(context.runtime, LOCAL_EXECUTION_HOST_ID, removed)
      invalidateLocalWorktreeMetadataPruneInputsForOwners(
        removed,
        'missing-worktree-sessions-pruned'
      )
      const writtenScope = buildPrunedLocalWorktreeSaveScope(
        before,
        context.runtime.state.workspaceSession,
        removed
      )
      scheduleSave(
        context.scheduling,
        [WORKSPACE_SESSION_DOMAINS[0]],
        LOCAL_EXECUTION_HOST_ID,
        writtenScope
      )
    }
    return removed
  }
}

export function hasPersistedWorkspaceSession(
  owner: SessionHostPartitionOperations,
  hostId: WorkspaceSessionPartitionId
): boolean {
  return (
    hostId === LOCAL_EXECUTION_HOST_ID ||
    owner[sessionHostPartitionOperationsContext].runtime.state.workspaceSessionsByHostId?.[
      hostId
    ] !== undefined
  )
}

export function removeWorkspaceSessionOwnersInPartition(
  owner: SessionHostPartitionOperations,
  worktreeIds: Iterable<string>,
  resolved: WorkspaceSessionPartitionId,
  options: WorkspaceSessionOwnerRemovalOptions & { rescueDirtyDrafts?: boolean } = {}
): void {
  if (!hasPersistedWorkspaceSession(owner, resolved)) {
    return
  }
  const ownerKeys = filterRemovablePartitionOwners(worktreeIds, resolved)
  if (ownerKeys.size === 0) {
    return
  }
  const { runtime, scheduling } = owner[sessionHostPartitionOperationsContext]
  const localDomain = WORKSPACE_SESSION_DOMAINS[0]
  const isLocal = resolved === LOCAL_EXECUTION_HOST_ID
  const domains = [isLocal ? localDomain : WORKSPACE_SESSION_DOMAINS[1]]
  const forgot = forgetHeldWorktrees(runtime, resolved, ownerKeys)
  const initialSession = owner.getWorkspaceSession(resolved)
  const saveRemoval = (scope: WrittenWorkspaceScope | undefined, saveFloating: boolean) => {
    scheduleSave(scheduling, domains, resolved, scope)
    if (saveFloating && !isLocal) {
      scheduleSave(scheduling, [localDomain], LOCAL_EXECUTION_HOST_ID, {
        workspaces: new Set([FLOATING_TERMINAL_WORKTREE_ID])
      })
    }
  }
  const { rescued, rescuedLocal, nextLocalSession, current, writtenScope } =
    prepareRescuedRemovalContext(
      runtime,
      initialSession,
      resolved,
      ownerKeys,
      options.rescueDirtyDrafts === true,
      (scope) => saveRemoval(scope, true)
    )
  const advance = options.advanceTerminalTopologyRevision ?? true
  const session = removeWorkspaceSessionOwners(current, ownerKeys, {
    advanceTerminalTopologyRevision: advance
  })
  noteRuntimeTopologyChangesForOwners(runtime, resolved, ownerKeys, advance)
  if (!session || session === current) {
    return forgot
      ? scheduleSave(scheduling, domains, resolved, { workspaces: ownerKeys })
      : undefined
  }
  notePurgedOwnerSessionPatch(initialSession, session, ownerKeys, rescuedLocal, writtenScope)
  invalidateLocalWorktreeMetadataPruneInputsForOwners(ownerKeys, 'session-owner-removed')
  if (isLocal) {
    runtime.state.workspaceSession = session
  } else {
    if (rescued) {
      Object.assign(runtime.state, { [localDomain]: nextLocalSession })
    }
    storePartitionSession(runtime.state, resolved, session, { stampTeammateTabList: false })
  }
  saveRemoval(writtenScope, rescued)
}

const snapshotStorageOf = (host: SessionHostPartitionOperations) =>
  host[sessionHostPartitionOperationsContext].runtime.terminalScrollbackSnapshotStorage

export function setHostWorkspaceSession(
  owner: SessionHostPartitionOperations,
  hostId: WorkspaceSessionPartitionId,
  session: WorkspaceSessionState,
  written?: WrittenWorkspaceScope
): void {
  const { runtime, bindingRecovery, scheduling } = owner[sessionHostPartitionOperationsContext]
  const persisted = runtime.state.workspaceSessionsByHostId?.[hostId]
  const { nextSession, bindingsReplayed, saveScope } = normalizeHostWorkspaceSessionWrite(
    runtime,
    bindingRecovery,
    hostId,
    persisted,
    session,
    written
  )
  storePartitionSession(runtime.state, hostId, nextSession)
  const storedSession = runtime.state.workspaceSessionsByHostId?.[hostId] ?? nextSession
  if (persisted && !bindingsReplayed && saveScope) {
    noteSlicedSessionPatch(
      persisted,
      storedSession,
      [...saveScope.workspaces],
      saveScope.refs?.size ? [...saveScope.refs] : undefined
    )
  }
  scheduleSave(scheduling, ['workspaceSessionsByHostId'], hostId, saveScope)
}
