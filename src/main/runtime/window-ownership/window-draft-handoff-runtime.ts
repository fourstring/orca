import { toRuntimeExecutionHostId } from '../../../shared/execution-host/execution-host'
import {
  cloneWindowClaim,
  type WindowClaim,
  type WindowOwnershipView,
  type WorkspaceIdentity
} from '../../../shared/window-ownership/window-claims'
import type {
  WorkspaceOwnerChange,
  WorkspaceOwnerTransferBatch
} from '../../../shared/window-ownership/window-owner-resolution'
import type { WorkspaceSessionState } from '../../../shared/workspace-session/workspace-session-state-types'
import type { MainHeldPtyInputSegment } from '../../ipc/pty/delivery/pty-window-holder-bridge'
import type { RemoteServerLayoutManager } from '../workspace-layout/remote-server-layout-client'
import type { WorkspaceLayoutStream } from '../terminal/surface/workspace-layout-stream'
import type { PlannedTransferAction } from './window-draft-handoff-resolve'
import type { AuthoritativeRemoteLayoutSource } from './window-draft-handoff-uncertain'
import type {
  AcceptReleaseDraftsRequest,
  AcceptReleaseDraftsResult,
  ConfirmDraftAdoptionEntry,
  ConfirmDraftAdoptionResult,
  ReleaseHoldQueryResult
} from '../../../shared/window-ownership/window-ownership-contracts'
import type { WindowOwnershipLayoutPort, WindowOwnershipPorts } from './window-ownership-ports'
import type { WindowOwnershipService } from './window-ownership'
import type { WindowOwnershipState } from './window-ownership-state'

export function createBoundDraftHandoff(
  state: WindowOwnershipState,
  getPorts: () => WindowOwnershipPorts
) {
  return {
    acceptReleaseDrafts: (
      windowKey: string,
      request: AcceptReleaseDraftsRequest
    ): AcceptReleaseDraftsResult =>
      state.draftHandoff.acceptReleaseDrafts(windowKey, request, state, getPorts()),
    confirmDraftAdoption: (
      windowKey: string,
      entries: readonly ConfirmDraftAdoptionEntry[]
    ): ConfirmDraftAdoptionResult =>
      state.draftHandoff.confirmDraftAdoption(windowKey, entries, getPorts()),
    queryOrCancelRelease: (
      windowKey: string,
      transferId: string,
      cancelIfStuck?: boolean
    ): ReleaseHoldQueryResult => {
      if (cancelIfStuck && state.viewStateHandoff.hasStagedRelease(windowKey, transferId)) {
        state.viewStateHandoff.markReleaseUnconfirmed(transferId, getPorts())
      }
      return state.draftHandoff.queryOrCancelRelease(
        windowKey,
        transferId,
        cancelIfStuck,
        state,
        getPorts()
      )
    },
    readActiveRemoteDraftsForWindow: (envId: string, windowKey: string, worktreeId: string) =>
      state.draftHandoff.readActiveRemoteDraftsForWindow(envId, windowKey, worktreeId),
    readActiveLocalDraftsForWindow: (windowKey: string, worktreeId: string) =>
      state.draftHandoff.readActiveLocalDraftsForWindow(windowKey, worktreeId),
    hasPendingHandoffForWindow: (
      envId: string,
      windowKey: string,
      worktreeId: string,
      filePath: string,
      mode?: 'edit' | 'diff'
    ) =>
      state.draftHandoff.hasPendingHandoffForWindow(envId, windowKey, worktreeId, filePath, mode),
    hasHandoffForOtherWindow: (
      envId: string,
      windowKey: string,
      worktreeId: string,
      filePath: string,
      mode?: 'edit' | 'diff'
    ) => state.draftHandoff.hasHandoffForOtherWindow(envId, windowKey, worktreeId, filePath, mode),
    hasUncertainDraft: (
      envId: string,
      worktreeId: string,
      filePath: string,
      mode?: 'edit' | 'diff'
    ) => state.draftHandoff.hasUncertainDraft(envId, worktreeId, filePath, mode),
    listUncertainDrafts: () => state.draftHandoff.listUncertainDrafts(),
    listVerificationDrafts: () => state.draftHandoff.listVerificationDrafts(),
    dismissVerificationDraft: (transferId: string, resourceKey: string) =>
      state.draftHandoff.dismissVerificationDraft(transferId, resourceKey),
    reconcileUncertainRemoteDrafts: (params: {
      readonly envId: string
      readonly statusIdentity: string | null
      readonly touchedWorkspaces: ReadonlySet<string> | 'all'
      readonly authoritativeForUnmoved: boolean
      readonly cache: AuthoritativeRemoteLayoutSource
    }) =>
      state.draftHandoff.reconcileUncertainRemoteDrafts({ ...params, state, ports: getPorts() }),
    clearEnvironment: (envId: string, options?: { readonly dropUncertain?: boolean }) =>
      state.draftHandoff.clearEnvironment(envId, options)
  }
}

export type OwnershipCommitRollback = {
  readonly prevClaimsByWindow: Map<string, WindowClaim[]>
  readonly prevClaimByItem: WindowOwnershipState['claimByItem']
  readonly prevApplied: WindowOwnershipState['applied']
  readonly prevAppliedGroups: WindowOwnershipState['appliedGroups']
  readonly prevHolders: Map<string, string>
  readonly prevViews: Map<string, WindowOwnershipView>
  readonly prevWindowNumbers: Map<string, number>
  readonly prevParentWindows: Map<string, string>
  readonly prevRuntimeRehydration: ReturnType<
    WindowOwnershipState['runtimeRehydration']['snapshot']
  >
}

export function snapshotOwnershipCommit(state: WindowOwnershipState): OwnershipCommitRollback {
  const prevClaimsByWindow = new Map<string, WindowClaim[]>()
  for (const [key, list] of state.claimsByWindow) {
    prevClaimsByWindow.set(key, list.map(cloneWindowClaim))
  }
  return {
    prevClaimsByWindow,
    prevClaimByItem: new Map(state.claimByItem),
    prevApplied: new Map(state.applied),
    prevAppliedGroups: state.appliedGroups,
    prevHolders: new Map(state.holderByPty),
    prevViews: new Map(state.viewsByWindow),
    prevWindowNumbers: new Map(state.windowNumberByKey),
    prevParentWindows: new Map(state.parentWindowKeyByWindow),
    prevRuntimeRehydration: state.runtimeRehydration.snapshot()
  }
}

export function restoreOwnershipCommit(
  state: WindowOwnershipState,
  snap: OwnershipCommitRollback
): void {
  state.claimsByWindow = snap.prevClaimsByWindow
  state.claimByItem = snap.prevClaimByItem
  state.applied = snap.prevApplied
  state.appliedGroups = snap.prevAppliedGroups
  for (const [key, holder] of snap.prevHolders) {
    state.holderByPty.set(key, holder)
  }
  state.viewsByWindow = snap.prevViews
  state.windowNumberByKey = snap.prevWindowNumbers
  state.parentWindowKeyByWindow = snap.prevParentWindows
  state.runtimeRehydration.restore(snap.prevRuntimeRehydration)
}

export function planCommitDraftsOrFail(params: {
  readonly state: WindowOwnershipState
  readonly ports: WindowOwnershipPorts
  readonly transferIds?: readonly string[]
  readonly applicableChanges: readonly WorkspaceOwnerChange[]
  readonly applicableBatches: readonly WorkspaceOwnerTransferBatch[]
  readonly groupChanged: readonly WorkspaceIdentity[]
  readonly forceHolderSync?: readonly WorkspaceIdentity[]
  readonly requiredLiveTargetWindowKey?: string
  readonly rollback: OwnershipCommitRollback
  readonly heldInputByPty: ReadonlyMap<string, readonly MainHeldPtyInputSegment[]>
  readonly deliveredHeldPtys: Set<string>
  readonly deliverHeld: (
    state: WindowOwnershipState,
    ports: WindowOwnershipPorts,
    heldInputByPty: ReadonlyMap<string, readonly MainHeldPtyInputSegment[]>,
    deliveredHeldPtys: Set<string>
  ) => void
}): readonly PlannedTransferAction[] | null {
  const changedWorkspaces = new Set<WorkspaceIdentity>([
    ...params.applicableChanges.map((change) => change.workspace),
    ...params.groupChanged,
    ...(params.forceHolderSync ?? [])
  ])
  const planned = params.state.draftHandoff.planCommitTransfers({
    transferIds: params.transferIds,
    state: params.state,
    ports: params.ports,
    applicableChanges: params.applicableChanges,
    changedWorkspaces
  })
  if (planned.ok) {
    return planned.actions
  }
  restoreOwnershipCommit(params.state, params.rollback)
  params.deliverHeld(params.state, params.ports, params.heldInputByPty, params.deliveredHeldPtys)
  const affected = [...new Set([...changedWorkspaces, ...planned.workspaces])]
  for (const source of new Set(params.applicableBatches.map((batch) => batch.fromWindowKey))) {
    if (params.ports.windows.isLive(source)) {
      params.ports.windows.sendMoveFailed(source, {
        workspaces: affected,
        targetWindowKey: params.requiredLiveTargetWindowKey ?? '',
        reason: 'draft_flush_incomplete'
      })
    }
  }
  return null
}

export function wireRuntimeDraftHandoff(
  host: {
    readonly windowOwnership: WindowOwnershipService
    readonly remoteServerLayouts: RemoteServerLayoutManager
  },
  layoutStream: WorkspaceLayoutStream,
  store: { getWorkspaceSession(hostId: string): WorkspaceSessionState | undefined }
): NonNullable<WindowOwnershipLayoutPort['editorDrafts']> {
  const {
    windowOwnership: { draftHandoff, viewStateHandoff },
    remoteServerLayouts
  } = host
  remoteServerLayouts.partitions.drafts.setHandoffSource({
    readActiveDraftsForWindow: (envId, windowKey, workspaceKey) =>
      draftHandoff.readActiveRemoteDraftsForWindow(envId, windowKey, workspaceKey),
    hasPendingHandoffForWindow: (envId, windowKey, worktreeId, filePath, mode) =>
      draftHandoff.hasPendingHandoffForWindow(envId, windowKey, worktreeId, filePath, mode),
    hasHandoffForOtherWindow: (envId, windowKey, worktreeId, filePath, mode) =>
      draftHandoff.hasHandoffForOtherWindow(envId, windowKey, worktreeId, filePath, mode),
    hasUncertainDraft: (envId, worktreeId, filePath, mode) =>
      draftHandoff.hasUncertainDraft(envId, worktreeId, filePath, mode),
    reconcileBeforeFanout: (params) => {
      const workspaces = draftHandoff.reconcileUncertainRemoteDrafts(params)
      try {
        viewStateHandoff.reconcileUncertainRemoteViews(params)
      } catch {
        // Optional view-state reconciliation must never disrupt draft handoff or frame fanout.
      }
      return workspaces
    },
    clearEnvironment: (envId, options) => {
      draftHandoff.clearEnvironment(envId, options)
      viewStateHandoff.clearEnvironment(envId, options)
    }
  })
  layoutStream.setWindowHandoffDraftsReader((windowKey, key) =>
    draftHandoff.readActiveLocalDraftsForWindow(windowKey, key)
  )
  return {
    isPureClientEnvironment: (envId) => remoteServerLayouts.partitions.drafts.canAccept(envId),
    transferPureClientDraft: (envId, from, to, tabKey, file) =>
      remoteServerLayouts.partitions.drafts.transfer(envId, from, to, tabKey, file),
    restorePureClientDraftIfAbsent: (envId, windowKey, tabKey, file) =>
      remoteServerLayouts.partitions.drafts.restoreIfAbsent(envId, windowKey, tabKey, file),
    getRemoteSessionMeta: (envId) => remoteServerLayouts.remoteSessionMetaFor(envId),
    refreshRemoteAuthoritativeSnapshot: (envId, reason) =>
      remoteServerLayouts.refreshSessionSnapshotForReconcile(envId, reason),
    clearPureClientDraft: (envId, from, tabKey) =>
      remoteServerLayouts.partitions.drafts.clear(envId, from, tabKey),
    readLegacyMirrorDraft: (envId, worktreeId, filePath) => {
      const files = store.getWorkspaceSession(toRuntimeExecutionHostId(envId))
        ?.openFilesByWorktree?.[worktreeId]
      const match = files?.find(
        (file) =>
          file.filePath === filePath &&
          file.readOnly !== true &&
          file.dirtyDraftContent !== undefined
      )
      return match?.dirtyDraftContent === undefined
        ? undefined
        : {
            dirtyDraftContent: match.dirtyDraftContent,
            ...(match.lastKnownDiskSignature !== undefined
              ? { lastKnownDiskSignature: match.lastKnownDiskSignature }
              : {})
          }
    },
    noteLocalDraftAdopted: (windowKey, worktreeId, draftKeys) =>
      layoutStream.noteWindowHandoffDraftAdopted(windowKey, worktreeId, draftKeys)
  }
}
