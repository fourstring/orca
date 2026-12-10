import { translate } from '@/i18n/i18n'
import { hasEditorBytesDraft } from '@/components/editor/save/bytes/editor-bytes-documents'
import {
  flushClosingEditorBuffers,
  flushEditorFrames,
  hasPendingEditorBufferChange
} from '@/components/editor/save/flush/editor-pending-flush'
import { getResolvedExecutionHostIdForWorktree } from '@/lib/workspace/ownership/resolved-worktree-execution-host'
import { afterPendingTabs } from '@/runtime/workspace-layout/intents/layout-owner-pending-tabs'
import { useAppStore } from '@/store/index'
import { editorBufferSiblingViewIds } from '@/store/slices/editor/buffers/editor-buffer-views'
import {
  editorContentIsReferenced,
  editorPlacementIndex
} from '@/store/slices/editor/tabs/workspace-editor-files'
import type { AppState } from '@/store/types'
import type { ExecutionHostId } from '../../../shared/execution-host/execution-host'
import type { WindowBusTarget } from '../../../shared/multi-window/window-bus-protocol'
import type {
  EditorTabTransferDirection,
  SyncMovedDraftPayload
} from './editor-tab-transfer-payload'
import {
  EDITOR_TAB_TRANSFER_RPC_NAMESPACE,
  EDITOR_TAB_TRANSFER_SYNC_DRAFT_METHOD
} from './receive-moved-editor-tab'
import { isKnownPrimaryWorkspace } from './right-sidebar-delegation-payload-parsers'
import { isWindowBusError, type callWindowRpc } from './window-bus-client'

export function transferFailureMessage(
  error: unknown,
  direction: EditorTabTransferDirection
): string {
  if (isWindowBusError(error)) {
    if (error.code === 'RPC_TIMEOUT') {
      return translate(
        'multiWindow.tabTransfer.timedOut',
        'The target window took too long to respond. Please try again.'
      )
    }
    if (error.code === 'SURFACE_NOT_DETACHED' || error.code === 'TARGET_WINDOW_CLOSED') {
      return direction === 'to-auxiliary'
        ? translate(
            'multiWindow.tabTransfer.sidebarWindowUnavailable',
            'The detached sidebar window is no longer open.'
          )
        : translate(
            'multiWindow.delegation.primaryUnavailable',
            'Could not reach the main Orca window.'
          )
    }
  }
  return translate(
    'multiWindow.tabTransfer.moveFailed',
    'Could not move this tab to the other window.'
  )
}

function awaitPendingTabsSettled(tabIds: readonly string[]): Promise<void> {
  if (tabIds.length === 0) {
    return Promise.resolve()
  }
  return new Promise((resolve) => afterPendingTabs(tabIds, () => resolve()))
}

export function willTransferDeactivatePrimaryWorkspace(
  state: AppState,
  fileId: string,
  unifiedTabId: string,
  placementWorkspaceId: string,
  wasDirty: boolean
): boolean {
  if (state.activeWorktreeId !== placementWorkspaceId) {
    return false
  }
  const tabsInWorkspace = state.unifiedTabsByWorktree[placementWorkspaceId] ?? []
  const fileIdsClosed = wasDirty
    ? new Set([fileId, ...editorBufferSiblingViewIds(state, fileId)])
    : new Set([fileId])
  const allTabsForFile = editorPlacementIndex(state.unifiedTabsByWorktree).tabIdsByEntityId.get(
    fileId
  )
  const closesOnlyOneTab = !wasDirty && Boolean(allTabsForFile && allTabsForFile.size > 1)
  const remainingUnified = tabsInWorkspace.some((tab) =>
    closesOnlyOneTab
      ? tab.id !== unifiedTabId
      : !fileIdsClosed.has(tab.entityId) && tab.id !== unifiedTabId
  )
  const hasBrowser = (state.browserTabsByWorktree[placementWorkspaceId] ?? []).length > 0
  const hasTerminal = (state.tabsByWorktree[placementWorkspaceId] ?? []).length > 0
  return !remainingUnified && !hasBrowser && !hasTerminal
}

export function resolvePlacementExecutionHostId(
  state: AppState,
  placementWorkspaceId: string,
  fileWorktreeId: string,
  tabHostId: ExecutionHostId | undefined,
  fileExecutionHostId: ExecutionHostId
): ExecutionHostId | undefined {
  // Resolve workspace host before tab.executionHostId: client-local logs in SSH workspaces and external SSH files in local workspaces stamp file host on the tab.
  if (state.activeWorktreeId === placementWorkspaceId && state.activeWorkspaceExecutionHostId) {
    return state.activeWorkspaceExecutionHostId
  }
  const resolved = getResolvedExecutionHostIdForWorktree(state, placementWorkspaceId)
  if (resolved) {
    return resolved
  }
  if (tabHostId && isKnownPrimaryWorkspace(state, placementWorkspaceId, tabHostId)) {
    return tabHostId
  }
  return placementWorkspaceId === fileWorktreeId &&
    isKnownPrimaryWorkspace(state, placementWorkspaceId, fileExecutionHostId)
    ? fileExecutionHostId
    : undefined
}

export async function closeTransferredSourceFile(
  fileId: string,
  unifiedTabId: string,
  wasDirty: boolean
): Promise<void> {
  const state = useAppStore.getState()
  const targetFileIds = wasDirty
    ? [...new Set([fileId, ...editorBufferSiblingViewIds(state, fileId)])]
    : [fileId]
  const hasUntitled = state.openFiles.some(
    (candidate) => targetFileIds.includes(candidate.id) && candidate.isUntitled === true
  )
  if (hasUntitled) {
    // Explicit false (not undefined) suppresses untitled disk deletion because shouldDeleteUntouchedUntitledFile checks `!== false`.
    useAppStore.setState((s) => ({
      openFiles: s.openFiles.map((candidate) =>
        targetFileIds.includes(candidate.id) && candidate.isUntitled === true
          ? { ...candidate, deleteUntouchedOnClose: false }
          : candidate
      )
    }))
  }

  const placementIndex = editorPlacementIndex(useAppStore.getState().unifiedTabsByWorktree)
  if (!wasDirty) {
    const allTabsForFile = placementIndex.tabIdsByEntityId.get(fileId)
    if (allTabsForFile && allTabsForFile.size > 1) {
      useAppStore.getState().closeUnifiedTab(unifiedTabId, {
        editorRetirementHandled: true,
        recordClose: 'cleanup',
        recordInteraction: false
      })
      await awaitPendingTabsSettled([unifiedTabId])
      if (!editorContentIsReferenced(useAppStore.getState(), fileId)) {
        const remainingTabs = [
          ...(editorPlacementIndex(
            useAppStore.getState().unifiedTabsByWorktree
          ).tabIdsByEntityId.get(fileId) ?? [])
        ]
        useAppStore.getState().closeFile(fileId, {
          captureRecentlyClosed: false,
          closeAllPlacements: true
        })
        await awaitPendingTabsSettled(remainingTabs)
      }
      return
    }
    const tabIdsToAwait = [...(allTabsForFile ?? [])]
    useAppStore.getState().closeFile(fileId, {
      captureRecentlyClosed: false,
      closeAllPlacements: true
    })
    await awaitPendingTabsSettled(tabIdsToAwait)
    return
  }

  const tabIdsToAwait = targetFileIds.flatMap((id) => [
    ...(placementIndex.tabIdsByEntityId.get(id) ?? [])
  ])
  for (const id of targetFileIds) {
    if (useAppStore.getState().openFiles.some((candidate) => candidate.id === id)) {
      useAppStore.getState().closeFile(id, {
        captureRecentlyClosed: false,
        closeAllPlacements: true
      })
    }
  }
  await awaitPendingTabsSettled(tabIdsToAwait)
}

export async function reconcilePostRpcSourceEdits(args: {
  fileId: string
  unifiedTabId: string
  placementWorkspaceId: string
  placementExecutionHostId: ExecutionHostId | undefined
  targetFileId: string
  canCarryDraft: boolean
  shouldPinIfPrimaryEmpties: boolean
  snapshotDraft: string | undefined
  snapshotHasDraft: boolean
  snapshotIsDirty: boolean
  target: WindowBusTarget
  invoke: typeof callWindowRpc
  timeoutMs: number
}): Promise<{ readonly canCloseSource: boolean; readonly effectiveDirty: boolean }> {
  const {
    fileId,
    unifiedTabId,
    placementWorkspaceId,
    placementExecutionHostId,
    targetFileId,
    canCarryDraft,
    shouldPinIfPrimaryEmpties,
    snapshotDraft,
    snapshotHasDraft,
    snapshotIsDirty,
    target,
    invoke,
    timeoutMs
  } = args

  const postRpcFlushed = await flushEditorFrames(useAppStore.getState(), fileId)
  flushClosingEditorBuffers(useAppStore.getState(), [fileId])
  const postState = useAppStore.getState()
  const postFile = postState.openFiles.find((candidate) => candidate.id === fileId)
  const postDraft = postState.editorDrafts[fileId]
  const postHasDraft = fileId in postState.editorDrafts
  const editedDuringRpc =
    !postRpcFlushed ||
    hasEditorBytesDraft(fileId) ||
    hasPendingEditorBufferChange(postState, fileId) ||
    postDraft !== snapshotDraft ||
    postHasDraft !== snapshotHasDraft ||
    (postFile !== undefined && postFile.isDirty !== snapshotIsDirty)

  if (!editedDuringRpc) {
    return { canCloseSource: true, effectiveDirty: snapshotDraft !== undefined }
  }
  if (
    !canCarryDraft ||
    !postRpcFlushed ||
    postDraft === undefined ||
    hasEditorBytesDraft(fileId) ||
    hasPendingEditorBufferChange(postState, fileId)
  ) {
    return { canCloseSource: false, effectiveDirty: true }
  }

  const willEmptyPrimaryNow =
    shouldPinIfPrimaryEmpties &&
    willTransferDeactivatePrimaryWorkspace(
      postState,
      fileId,
      unifiedTabId,
      placementWorkspaceId,
      true
    )
  const syncPayload: SyncMovedDraftPayload = {
    fileId: targetFileId,
    ...(snapshotDraft !== undefined ? { expectedDraft: snapshotDraft } : {}),
    nextDraft: postDraft,
    ...(postFile?.lastKnownDiskSignature
      ? { lastKnownDiskSignature: postFile.lastKnownDiskSignature }
      : {}),
    ...(postFile?.externalMutation ? { externalMutation: postFile.externalMutation } : {}),
    ...(willEmptyPrimaryNow
      ? {
          pinWorkspace: {
            placementWorkspaceId,
            ...(placementExecutionHostId ? { placementExecutionHostId } : {})
          }
        }
      : {})
  }
  const syncResult = await invoke<{ readonly ok: boolean }>(
    target,
    EDITOR_TAB_TRANSFER_RPC_NAMESPACE,
    EDITOR_TAB_TRANSFER_SYNC_DRAFT_METHOD,
    [syncPayload],
    { timeoutMs }
  ).catch(() => ({ ok: false }))
  if (syncResult?.ok !== true) {
    return { canCloseSource: false, effectiveDirty: true }
  }
  // Re-flush frames and debounced views (e.g. TipTap 300ms serialization) to catch typing during syncMovedDraft.
  const afterSyncFlushed = await flushEditorFrames(useAppStore.getState(), fileId)
  flushClosingEditorBuffers(useAppStore.getState(), [fileId])
  const finalState = useAppStore.getState()
  const stillUnchanged =
    afterSyncFlushed &&
    finalState.editorDrafts[fileId] === postDraft &&
    !hasEditorBytesDraft(fileId) &&
    !hasPendingEditorBufferChange(finalState, fileId)
  return { canCloseSource: stillUnchanged, effectiveDirty: true }
}
