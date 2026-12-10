import { toast } from 'sonner'
import { isAuxiliarySlotTransferBlocked } from '@/app-shell/multi-window/auxiliary-deck-persistence-gate'
import { requestEditorSaveQuiesce } from '@/components/editor/autosave/editor-autosave'
import { hasEditorBytesDraft } from '@/components/editor/save/bytes/editor-bytes-documents'
import {
  flushClosingEditorBuffers,
  flushEditorFrames,
  hasPendingEditorBufferChange
} from '@/components/editor/save/flush/editor-pending-flush'
import { translate } from '@/i18n/i18n'
import { getOpenFileExecutionHostId } from '@/lib/workspace/ownership/unified-tab-host-ownership'
import { useAppStore } from '@/store/index'
import { editorTabWorkspace } from '@/store/slices/editor/tabs/workspace-editor-files'
import {
  isAuxiliaryWorkbenchWindow,
  isPrimaryWorkbenchWindow,
  readCurrentWindowSlotKey
} from '@/store/slices/right-sidebar/right-sidebar-dock-mode'
import type { WindowBusTarget } from '../../../shared/multi-window/window-bus-protocol'
import {
  acquireEditorTabTransferLock,
  buildEditorTabTransferLockKey,
  getPrimaryRedockEpoch,
  isPrimaryAuxiliarySlotRedocking
} from './editor-tab-transfer-locks'
import { useWindowTopologyStore } from './window-topology-store'
import {
  canCarryTransferableTextDraft,
  captureMovedViewState,
  isTransferableEditorFileTab,
  parseMovedEditorTabPayload,
  sanitizeTransferableFile,
  type EditorTabTransferDirection,
  type MoveEditorTabResult,
  type MovedEditorTabPayload
} from './editor-tab-transfer-payload'
import {
  closeTransferredSourceFile,
  reconcilePostRpcSourceEdits,
  resolvePlacementExecutionHostId,
  transferFailureMessage,
  willTransferDeactivatePrimaryWorkspace
} from './editor-tab-transfer-source-cleanup'
import {
  EDITOR_TAB_TRANSFER_HANDLERS,
  EDITOR_TAB_TRANSFER_RECEIVE_METHOD,
  EDITOR_TAB_TRANSFER_RPC_NAMESPACE,
  EDITOR_TAB_TRANSFER_SYNC_DRAFT_METHOD,
  handleReceiveMovedEditorTab
} from './receive-moved-editor-tab'
import { callWindowRpc, type WindowBusClient } from './window-bus-client'

export {
  EDITOR_TAB_TRANSFER_HANDLERS,
  EDITOR_TAB_TRANSFER_RECEIVE_METHOD,
  EDITOR_TAB_TRANSFER_RPC_NAMESPACE,
  EDITOR_TAB_TRANSFER_SYNC_DRAFT_METHOD,
  handleReceiveMovedEditorTab,
  isTransferableEditorFileTab,
  parseMovedEditorTabPayload,
  type EditorTabTransferDirection,
  type MoveEditorTabResult,
  type MovedEditorTabPayload
}

const TRANSFER_RPC_TIMEOUT_MS = 5_000

export async function moveEditorTabToOtherWindow(options: {
  fileId: string
  unifiedTabId: string
  isPinned?: boolean
  client?: WindowBusClient
}): Promise<boolean> {
  const { fileId, unifiedTabId, isPinned, client } = options
  const initialState = useAppStore.getState()
  const initialFile = initialState.openFiles.find((candidate) => candidate.id === fileId)
  if (!initialFile) {
    return false
  }
  const direction: EditorTabTransferDirection = isPrimaryWorkbenchWindow()
    ? 'to-auxiliary'
    : 'to-primary'
  const placementWorkspaceId =
    editorTabWorkspace(initialState.unifiedTabsByWorktree, unifiedTabId) ?? initialFile.worktreeId
  if (!isTransferableEditorFileTab(initialFile, placementWorkspaceId, direction)) {
    return false
  }
  if (
    (direction === 'to-primary' &&
      isAuxiliaryWorkbenchWindow() &&
      isAuxiliarySlotTransferBlocked(readCurrentWindowSlotKey())) ||
    (direction === 'to-auxiliary' && isPrimaryAuxiliarySlotRedocking('right-sidebar'))
  ) {
    return false
  }

  const lockKey = buildEditorTabTransferLockKey({ state: initialState, file: initialFile })
  const releaseLock = acquireEditorTabTransferLock(lockKey, fileId)
  if (!releaseLock) {
    return false
  }

  let releaseAutosaveHold: (() => void) | null = null
  try {
    releaseAutosaveHold = await requestEditorSaveQuiesce({ fileId, hold: true })
    const framesFlushed = await flushEditorFrames(useAppStore.getState(), fileId)
    if (!framesFlushed) {
      toast.warning(
        translate(
          'multiWindow.tabTransfer.flushFailed',
          'Could not flush pending edits before moving this tab. Save your changes and try again.'
        )
      )
      return false
    }
    flushClosingEditorBuffers(useAppStore.getState(), [fileId])

    if (
      direction === 'to-primary' &&
      isAuxiliaryWorkbenchWindow() &&
      isAuxiliarySlotTransferBlocked(readCurrentWindowSlotKey())
    ) {
      return false
    }

    const freshState = useAppStore.getState()
    const freshFile = freshState.openFiles.find((candidate) => candidate.id === fileId)
    if (!freshFile) {
      return false
    }
    const sanitizedFile = sanitizeTransferableFile(freshFile)
    if (!sanitizedFile) {
      return false
    }
    const canCarryDraft = canCarryTransferableTextDraft(freshFile)
    const hasOpaqueDirtyDraft =
      hasEditorBytesDraft(freshFile.id) ||
      hasPendingEditorBufferChange(freshState, freshFile.id) ||
      (freshFile.isDirty &&
        freshFile.readOnly !== true &&
        (!canCarryDraft || !(freshFile.id in freshState.editorDrafts)))
    if (hasOpaqueDirtyDraft) {
      const label = freshFile.relativePath || freshFile.filePath
      toast.warning(
        translate(
          'multiWindow.tabTransfer.unsavedNonTextDraft',
          'Save your changes before moving "{{file}}" to the other window.',
          { file: label }
        )
      )
      return false
    }

    const freshPlacementWorkspaceId =
      editorTabWorkspace(freshState.unifiedTabsByWorktree, unifiedTabId) ?? freshFile.worktreeId
    const freshTab = (freshState.unifiedTabsByWorktree[freshPlacementWorkspaceId] ?? []).find(
      (tab) => tab.id === unifiedTabId
    )
    const effectivePinned = freshTab?.isPinned ?? isPinned ?? false
    const snapshotHasDraft = freshFile.id in freshState.editorDrafts
    const dirtyDraftContent =
      canCarryDraft && (freshFile.isDirty || snapshotHasDraft)
        ? freshState.editorDrafts[freshFile.id]
        : undefined
    const fileExecutionHostId = getOpenFileExecutionHostId(freshFile)
    const placementExecutionHostId = resolvePlacementExecutionHostId(
      freshState,
      freshPlacementWorkspaceId,
      freshFile.worktreeId,
      freshTab?.executionHostId,
      fileExecutionHostId
    )
    const viewState = captureMovedViewState(freshState, freshFile)
    const willDeactivatePrimaryWorkspace =
      direction === 'to-auxiliary' &&
      willTransferDeactivatePrimaryWorkspace(
        freshState,
        freshFile.id,
        unifiedTabId,
        freshPlacementWorkspaceId,
        dirtyDraftContent !== undefined
      )

    const payload: MovedEditorTabPayload = {
      file: sanitizedFile,
      placementWorkspaceId: freshPlacementWorkspaceId,
      fileExecutionHostId,
      ...(placementExecutionHostId ? { placementExecutionHostId } : {}),
      ...(effectivePinned ? { isPinned: true } : {}),
      ...(dirtyDraftContent !== undefined ? { dirtyDraftContent } : {}),
      ...(viewState !== undefined ? { viewState } : {}),
      ...(willDeactivatePrimaryWorkspace ? { willDeactivatePrimaryWorkspace: true } : {}),
      ...(direction === 'to-auxiliary'
        ? {
            primaryActiveWorktreeId: freshState.activeWorktreeId,
            primaryActiveExecutionHostId: freshState.activeWorkspaceExecutionHostId
          }
        : {})
    }

    const targetAuxWindowId =
      direction === 'to-auxiliary'
        ? useWindowTopologyStore.getState().detachedWindowBySurfaceKind['right-sidebar']?.windowId
        : undefined
    const primaryRedockEpochBefore =
      direction === 'to-auxiliary' ? getPrimaryRedockEpoch('right-sidebar') : 0

    const target: WindowBusTarget =
      direction === 'to-auxiliary'
        ? targetAuxWindowId
          ? { kind: 'unicast', windowId: targetAuxWindowId }
          : { kind: 'surface-owner', surfaceKind: 'right-sidebar' }
        : { kind: 'unicast', windowId: 'win_primary' }

    const invoke = client ? client.callWindowRpc : callWindowRpc
    const result = await invoke<MoveEditorTabResult>(
      target,
      EDITOR_TAB_TRANSFER_RPC_NAMESPACE,
      EDITOR_TAB_TRANSFER_RECEIVE_METHOD,
      [payload],
      { timeoutMs: TRANSFER_RPC_TIMEOUT_MS }
    )
    if (!result || result.ok !== true) {
      const reason = result && 'reason' in result ? result.reason : undefined
      const message =
        result && 'message' in result && result.message
          ? result.message
          : transferFailureMessage(null, direction)
      if (reason === 'conflicting_dirty_draft' || reason === 'transfer_in_progress') {
        toast.warning(message)
      } else {
        toast.error(message)
      }
      return false
    }

    const postRpc = await reconcilePostRpcSourceEdits({
      fileId,
      unifiedTabId,
      placementWorkspaceId: freshPlacementWorkspaceId,
      placementExecutionHostId,
      targetFileId: result.fileId,
      canCarryDraft,
      shouldPinIfPrimaryEmpties: direction === 'to-auxiliary' && !willDeactivatePrimaryWorkspace,
      snapshotDraft: dirtyDraftContent,
      snapshotHasDraft,
      snapshotIsDirty: freshFile.isDirty,
      target,
      invoke,
      timeoutMs: TRANSFER_RPC_TIMEOUT_MS
    })
    if (!postRpc.canCloseSource) {
      const label = freshFile.relativePath || freshFile.filePath
      toast.warning(
        translate(
          'multiWindow.tabTransfer.editedDuringMove',
          'Edits were made while moving "{{file}}". Kept this tab open so no changes were lost.',
          { file: label }
        )
      )
      return false
    }

    if (direction === 'to-auxiliary') {
      const liveAuxWindowId =
        useWindowTopologyStore.getState().detachedWindowBySurfaceKind['right-sidebar']?.windowId
      const redockOrCloseInterrupted =
        isPrimaryAuxiliarySlotRedocking('right-sidebar') ||
        getPrimaryRedockEpoch('right-sidebar') !== primaryRedockEpochBefore ||
        (targetAuxWindowId !== undefined && liveAuxWindowId !== targetAuxWindowId)
      if (redockOrCloseInterrupted) {
        return true
      }
    }

    if (
      direction === 'to-primary' &&
      isAuxiliaryWorkbenchWindow() &&
      isAuxiliarySlotTransferBlocked(readCurrentWindowSlotKey())
    ) {
      return true
    }

    await closeTransferredSourceFile(freshFile.id, unifiedTabId, postRpc.effectiveDirty)
    return true
  } catch (error) {
    toast.error(transferFailureMessage(error, direction))
    return false
  } finally {
    releaseAutosaveHold?.()
    releaseLock()
  }
}
