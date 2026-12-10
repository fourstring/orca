import { activateAndRevealWorkspaceWithOutcome } from '@/lib/workspace/activation/worktree-activation'
import { useAppStore } from '@/store/index'
import type { ExecutionHostId } from '../../../shared/execution-host/execution-host'
import type { WindowSlotKey } from '../../../shared/multi-window/window-descriptor-types'
import type { MovedEditorTabPayload } from './editor-tab-transfer-payload'
import {
  commitAuxiliaryWorkspaceTransition,
  useAuxiliaryWorkspaceContextStore
} from './workspace-context-sync'

export function pinMovedTargetTab(args: {
  placementWorkspaceId: string
  fileId: string
  preExistingTabIds: ReadonlySet<string>
}): void {
  const { placementWorkspaceId, fileId, preExistingTabIds } = args
  const liveState = useAppStore.getState()
  const liveTargetTabs = (liveState.unifiedTabsByWorktree[placementWorkspaceId] ?? []).filter(
    (tab) => tab.entityId === fileId
  )
  const activeGroupId = liveState.activeGroupIdByWorktree[placementWorkspaceId]
  const activeGroupTabId = liveState.groupsByWorktree[placementWorkspaceId]?.find(
    (group) => group.id === activeGroupId
  )?.activeTabId
  const targetTab =
    liveTargetTabs.find((tab) => !preExistingTabIds.has(tab.id)) ??
    liveTargetTabs.find((tab) => tab.id === activeGroupTabId) ??
    liveTargetTabs[0]
  if (targetTab && !targetTab.isPinned) {
    liveState.pinTab(targetTab.id, { recordInteraction: false })
  }
}

export function rollbackOrphanedOpenFile(fileId: string): void {
  const live = useAppStore.getState().openFiles.find((candidate) => candidate.id === fileId)
  if (!live) {
    return
  }
  if (live.isUntitled === true) {
    useAppStore.setState((s) => ({
      openFiles: s.openFiles.map((candidate) =>
        candidate.id === fileId ? { ...candidate, deleteUntouchedOnClose: false } : candidate
      )
    }))
  }
  useAppStore.getState().closeFile(fileId, {
    captureRecentlyClosed: false,
    closeAllPlacements: true
  })
}

export function ensurePrimaryWorkspaceForMovedTab(
  placementWorkspaceId: string,
  placementExecutionHostId: ExecutionHostId | undefined
): boolean {
  const state = useAppStore.getState()
  const needsWorkspaceActivation =
    state.activeWorktreeId !== placementWorkspaceId ||
    (placementExecutionHostId !== undefined &&
      state.activeWorkspaceExecutionHostId !== placementExecutionHostId)
  if (needsWorkspaceActivation) {
    const outcome = activateAndRevealWorkspaceWithOutcome(placementWorkspaceId, {
      ...(placementExecutionHostId ? { executionHostId: placementExecutionHostId } : {}),
      providesInitialSurface: true
    })
    return !('refused' in outcome)
  }
  if (state.activeView !== 'terminal') {
    state.setActiveView('terminal')
  }
  return true
}

export function syncAuxiliaryWorkspaceForTransfer(
  slotKey: WindowSlotKey,
  payload: Pick<
    MovedEditorTabPayload,
    | 'placementWorkspaceId'
    | 'placementExecutionHostId'
    | 'willDeactivatePrimaryWorkspace'
    | 'primaryActiveWorktreeId'
    | 'primaryActiveExecutionHostId'
  >
): void {
  const {
    placementWorkspaceId,
    placementExecutionHostId,
    willDeactivatePrimaryWorkspace,
    primaryActiveWorktreeId,
    primaryActiveExecutionHostId
  } = payload
  const hostId = placementExecutionHostId ?? null
  const appState = useAppStore.getState()
  const syncState = useAuxiliaryWorkspaceContextStore.getState()
  const isAlreadyShowingTarget =
    appState.activeWorktreeId === placementWorkspaceId &&
    (placementExecutionHostId === undefined ||
      appState.activeWorkspaceExecutionHostId === placementExecutionHostId) &&
    syncState.context.effectiveWorktreeId === placementWorkspaceId &&
    (placementExecutionHostId === undefined ||
      syncState.context.effectiveExecutionHostId === placementExecutionHostId)

  if (willDeactivatePrimaryWorkspace === true) {
    // Primary will clear activeWorktreeId to null after closing its last tab; pin auxiliary so Follow mode cannot collapse its deck.
    commitAuxiliaryWorkspaceTransition(
      slotKey,
      syncState.context,
      {
        binding: { mode: 'pin', worktreeId: placementWorkspaceId, executionHostId: hostId },
        effectiveWorktreeId: placementWorkspaceId,
        effectiveExecutionHostId: hostId
      },
      syncState.seededFromStartup,
      true
    )
    return
  }

  if (isAlreadyShowingTarget) {
    return
  }

  const primaryMatchesPlacement =
    primaryActiveWorktreeId === placementWorkspaceId &&
    (placementExecutionHostId === undefined ||
      primaryActiveExecutionHostId === undefined ||
      primaryActiveExecutionHostId === placementExecutionHostId)

  if (syncState.context.binding.mode === 'follow' && primaryMatchesPlacement) {
    // Follow mode is catching up to primary's live workspace; advance effective target without flipping Follow -> Pin.
    useAuxiliaryWorkspaceContextStore.setState({
      primaryReadyWorktreeId: placementWorkspaceId,
      primaryReadyExecutionHostId: hostId
    })
    commitAuxiliaryWorkspaceTransition(
      slotKey,
      syncState.context,
      {
        binding: syncState.context.binding,
        effectiveWorktreeId: placementWorkspaceId,
        effectiveExecutionHostId: hostId
      },
      false,
      true
    )
    return
  }

  commitAuxiliaryWorkspaceTransition(
    slotKey,
    syncState.context,
    {
      binding: { mode: 'pin', worktreeId: placementWorkspaceId, executionHostId: hostId },
      effectiveWorktreeId: placementWorkspaceId,
      effectiveExecutionHostId: hostId
    },
    syncState.seededFromStartup,
    true
  )
}
