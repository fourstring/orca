import { toast } from 'sonner'
import { selectWorktreesByRepo } from '@/store/workspaces/catalog/workspace-record-fields'
import { useAppStore } from '@/store/index'
import { getIndexedAllWorktrees } from '@/store/slices/worktrees/listing/worktree-catalog-index'
import { getWorktreeOnHostFromState } from '@/store/workspaces/selection/worktree-on-host-selector'
import { toWorktreeRemovalTarget } from '../../../../../../shared/worktree/removal/removal'
import { findRepoForHost } from '@/store/repos/repo-host-identity'
import {
  showNoDeletableWorkspacesToast,
  showWorkspaceListChangedToast
} from '../../worktree-list/listing/stale-workspace-list-toast'
import { getWorkspaceDeleteLineage } from './workspace-delete-lineage'
import { resolveSshWorkspaceForget } from './ssh-workspace-forget-resolution'
import { resolveWorktreeOperationRouteForHost } from '@/lib/workspace/ownership/worktree-operation-route'
import { isPairedWebClientWindow } from '@/app-shell/chrome/desktop-window-chrome'
import { parseWorkspaceKey } from '../../../../../../shared/workspace/identity/workspace-scope'
import { getWorktreeExecutionHostId } from '../../../../../../shared/execution-host/execution-host'
import {
  resolveWorktreeBatchDeleteTargets,
  toWorktreeDeleteIdentities,
  type WorktreeBatchDeleteOptions,
  type WorktreeDeleteIdentity,
  type WorktreeDeleteOptions
} from './worktree-delete-request'
import { runWorktreeDeletesInParallel } from './worktree-delete-execution'
import { runWorktreeDeleteWithToast } from './run-worktree-delete-with-toast'
import { collectRemovalUnsavedFiles } from '@/components/editor/save/flush/removal-unsaved-editor-files'
import {
  isCrossWindowDirtyLeaseQueryEnabled,
  queryCrossWindowRemovalUnsavedFiles
} from './use-cross-window-removal-unsaved-files'
import {
  localizePrimaryDelegationError,
  resolvePrimaryWindowBusTarget
} from '@/window-bus/right-sidebar-delegation-client'
import { RIGHT_SIDEBAR_DELEGATION_NAMESPACE } from '@/window-bus/right-sidebar-delegation-types'
import { callWindowRpc } from '@/window-bus/window-bus-client'

function isAuxiliaryWorkbenchWindow(): boolean {
  return (
    typeof window !== 'undefined' && window.api?.windows?.bootstrap?.role === 'auxiliary-workbench'
  )
}

/** Standard Git-worktree deletion funnel; stale record/instance guards precede confirmation preferences. */
export function runWorktreeDelete(worktreeId: string, options: WorktreeDeleteOptions = {}): void {
  if (isAuxiliaryWorkbenchWindow()) {
    void callWindowRpc(
      resolvePrimaryWindowBusTarget(),
      RIGHT_SIDEBAR_DELEGATION_NAMESPACE,
      'deleteWorktree',
      [
        {
          worktreeId,
          ...(options.expectedHostId !== undefined
            ? { expectedHostId: options.expectedHostId }
            : {}),
          ...(Object.hasOwn(options, 'expectedInstanceId')
            ? {
                hasExpectedInstanceId: true,
                expectedInstanceId: options.expectedInstanceId
              }
            : {})
        }
      ]
    ).catch((err) => {
      toast.error(localizePrimaryDelegationError(err))
    })
    return
  }
  const state = useAppStore.getState()
  // Qualify row actions by host; an unqualified id shared by two hosts resolves to nothing, never the first copy.
  const target = getWorktreeOnHostFromState(state, worktreeId, options.expectedHostId) ?? null
  const instanceChanged =
    Object.hasOwn(options, 'expectedInstanceId') &&
    target?.instanceId !== options.expectedInstanceId
  if (!target || instanceChanged) {
    // Folder callers own another deletion route; missing Git records cannot establish that those workspaces vanished.
    if (parseWorkspaceKey(worktreeId)?.type !== 'folder') {
      showWorkspaceListChangedToast()
    }
    return
  }
  if (target.isMainWorktree) {
    const repo = findRepoForHost(state.repos, target.repoId, {
      hostId: target.hostId,
      settings: state.settings
    })
    // Git cannot remove primary checkouts; offer project removal while retaining files on disk.
    state.openModal('confirm-remove-folder', {
      repoId: target.repoId,
      displayName: repo?.displayName ?? target.displayName,
      hostId: getWorktreeExecutionHostId(target, repo ?? undefined)
    })
    return
  }
  if (target.hostId) {
    state.clearWorktreeDeleteState(worktreeId, target.hostId)
  } else {
    state.clearWorktreeDeleteState(worktreeId)
  }

  // This app's own SSH rows can only be forgotten; paired clients lack desktop SSH metadata, so their RPC must handle deletion instead.
  const matchingRepos = state.repos.filter((entry) => entry.id === target.repoId)
  const repo = target.hostId
    ? findRepoForHost(matchingRepos, target.repoId, { hostId: target.hostId })
    : matchingRepos.length === 1
      ? matchingRepos[0]
      : null
  const sshResolution = isPairedWebClientWindow()
    ? { kind: 'not-ssh' as const }
    : resolveSshWorkspaceForget({
        route: resolveWorktreeOperationRouteForHost(
          state,
          worktreeId,
          getWorktreeExecutionHostId(target, repo ?? undefined)
        ),
        sshTargetLabels: state.sshTargetLabels
      })
  if (sshResolution.kind !== 'not-ssh') {
    // Metadata-only forgetting cannot fail on registered lineage children, so skip their removal warning.
    state.openModal('forget-ssh-workspace', {
      worktreeId,
      // Why (STA-11912): a same-id replacement must not inherit this confirmation.
      worktreeDeleteIdentities: toWorktreeDeleteIdentities([target]),
      displayName: target.displayName,
      resolution: sshResolution
    })
    return
  }

  const deleteLineage = getWorkspaceDeleteLineage(
    target,
    getIndexedAllWorktrees(selectWorktreesByRepo(state)),
    state.worktreeLineageById
  )
  const hasLineageChildren = deleteLineage.descendants.length > 0
  // Skip-confirm preferences never authorize discarding unsaved editor text.
  const openDeleteModal = (): void => {
    useAppStore.getState().openModal('delete-worktree', {
      worktreeId,
      worktreeDeleteIdentities: toWorktreeDeleteIdentities([target]),
      ...(hasLineageChildren
        ? {
            lineageDeleteIdentities: toWorktreeDeleteIdentities(deleteLineage.deleteAllTargets),
            lineagePreserveIdentities: toWorktreeDeleteIdentities([
              target,
              ...deleteLineage.descendants
            ])
          }
        : {}),
      ...(hasLineageChildren ? { allowSkipConfirm: false } : {})
    })
  }
  const skipConfirm =
    (state.settings?.skipDeleteWorktreeConfirm ?? false) &&
    collectRemovalUnsavedFiles(useAppStore.getState, [target]).length === 0
  if (skipConfirm && !hasLineageChildren) {
    if (!isCrossWindowDirtyLeaseQueryEnabled()) {
      void runWorktreeDeleteWithToast(toWorktreeRemovalTarget(target), target.displayName)
      return
    }
    void queryCrossWindowRemovalUnsavedFiles(useAppStore.getState(), [target]).then(
      (remoteUnsaved) => {
        if (remoteUnsaved.length > 0) {
          openDeleteModal()
        } else {
          void runWorktreeDeleteWithToast(toWorktreeRemovalTarget(target), target.displayName)
        }
      }
    )
    return
  }
  openDeleteModal()
}

export function runWorktreeBatchDelete(
  requestedWorktrees: readonly string[] | readonly WorktreeDeleteIdentity[],
  options: WorktreeBatchDeleteOptions = {}
): boolean {
  if (isAuxiliaryWorkbenchWindow()) {
    void callWindowRpc(
      resolvePrimaryWindowBusTarget(),
      RIGHT_SIDEBAR_DELEGATION_NAMESPACE,
      'batchDeleteWorktrees',
      [
        {
          requestedWorktrees,
          ...(options.forceConfirm !== undefined ? { forceConfirm: options.forceConfirm } : {}),
          ...(options.forceOnConfirm !== undefined
            ? { forceOnConfirm: options.forceOnConfirm }
            : {})
        }
      ]
    ).catch((err) => {
      toast.error(localizePrimaryDelegationError(err))
    })
    return true
  }
  const state = useAppStore.getState()
  const targets = resolveWorktreeBatchDeleteTargets(requestedWorktrees, (worktreeId, hostId) =>
    getWorktreeOnHostFromState(state, worktreeId, hostId)
  )
  if (!targets) {
    showWorkspaceListChangedToast()
    return false
  }

  if (targets.length === 0) {
    showNoDeletableWorkspacesToast()
    return false
  }

  for (const target of targets) {
    if (target.hostId) {
      state.clearWorktreeDeleteState(target.id, target.hostId)
    } else {
      state.clearWorktreeDeleteState(target.id)
    }
  }

  // Bulk removal can destroy multiple directories; retain explicit confirmation.
  const singleTargetLineage =
    targets.length === 1
      ? getWorkspaceDeleteLineage(
          targets[0],
          getIndexedAllWorktrees(selectWorktreesByRepo(state)),
          state.worktreeLineageById
        )
      : null
  const singleTargetHasLineageChildren = (singleTargetLineage?.descendants.length ?? 0) > 0
  const openSingleDeleteModal = (): void => {
    useAppStore.getState().openModal('delete-worktree', {
      worktreeId: targets[0].id,
      worktreeDeleteIdentities: toWorktreeDeleteIdentities(targets),
      ...(singleTargetHasLineageChildren && singleTargetLineage
        ? {
            lineageDeleteIdentities: toWorktreeDeleteIdentities(
              singleTargetLineage.deleteAllTargets
            ),
            lineagePreserveIdentities: toWorktreeDeleteIdentities([
              targets[0],
              ...singleTargetLineage.descendants
            ])
          }
        : {}),
      ...(options.forceConfirm || singleTargetHasLineageChildren
        ? { allowSkipConfirm: false }
        : {}),
      ...(options.onDeleted ? { onDeleted: options.onDeleted } : {}),
      ...(options.forceOnConfirm === false ? { forceOnConfirm: false } : {})
    })
  }
  const runParallelSkipDelete = (): void => {
    void runWorktreeDeletesInParallel(targets, {
      onForceDeleted: (deletedTarget) => options.onDeleted?.([deletedTarget])
    }).then((deletedTargets) => {
      if (deletedTargets.length > 0) {
        options.onDeleted?.(deletedTargets)
      }
    })
  }
  const skipConfirm =
    !options.forceConfirm &&
    targets.length === 1 &&
    !singleTargetHasLineageChildren &&
    (state.settings?.skipDeleteWorktreeConfirm ?? false) &&
    collectRemovalUnsavedFiles(useAppStore.getState, targets).length === 0
  if (skipConfirm) {
    if (!isCrossWindowDirtyLeaseQueryEnabled()) {
      runParallelSkipDelete()
      return true
    }
    void queryCrossWindowRemovalUnsavedFiles(useAppStore.getState(), targets).then(
      (remoteUnsaved) => {
        if (remoteUnsaved.length > 0) {
          openSingleDeleteModal()
        } else {
          runParallelSkipDelete()
        }
      }
    )
    return true
  }

  if (targets.length === 1) {
    openSingleDeleteModal()
    return true
  }

  state.openModal('delete-worktree', {
    worktreeIds: targets.map((target) => target.id),
    worktreeDeleteIdentities: toWorktreeDeleteIdentities(targets),
    allowSkipConfirm: false,
    ...(options.onDeleted ? { onDeleted: options.onDeleted } : {}),
    ...(options.forceOnConfirm === false ? { forceOnConfirm: false } : {})
  })
  return true
}
