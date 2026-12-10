import { isAuxiliarySlotTransferBlocked } from '@/app-shell/multi-window/auxiliary-deck-persistence-gate'
import { hasEditorBytesDraft } from '@/components/editor/save/bytes/editor-bytes-documents'
import {
  flushClosingEditorBuffers,
  flushEditorFrames,
  hasPendingEditorBufferChange
} from '@/components/editor/save/flush/editor-pending-flush'
import { translate } from '@/i18n/i18n'
import { isClientLocalReadOnlyTab } from '@/lib/files/access/local-file-access'
import { afterPendingEntityTabs } from '@/runtime/workspace-layout/intents/layout-owner-pending-tabs'
import { useAppStore } from '@/store/index'
import {
  isAuxiliaryWorkbenchWindow,
  isPrimaryWorkbenchWindow,
  readCurrentWindowSlotKey
} from '@/store/slices/right-sidebar/right-sidebar-dock-mode'
import { isFloatingWorkspaceId } from '../../../shared/workspace/identity/floating-workspace-worktree'
import {
  acquireEditorTabTransferLock,
  buildEditorTabTransferLockKey,
  isAnyPrimaryRedockAdoptionInFlight
} from './editor-tab-transfer-locks'
import {
  applyMovedViewState,
  canCarryTransferableTextDraft,
  parseMovedEditorTabPayload,
  parseSyncMovedDraftPayload,
  type MoveEditorTabResult
} from './editor-tab-transfer-payload'
import { inspectTargetEditableConflicts } from './editor-tab-transfer-target-conflict'
import { openTransferredFileInTargetStore } from './editor-tab-transfer-target-open'
import {
  ensurePrimaryWorkspaceForMovedTab,
  pinMovedTargetTab,
  rollbackOrphanedOpenFile,
  syncAuxiliaryWorkspaceForTransfer
} from './editor-tab-transfer-workspace-binding'
import { isKnownPrimaryWorkspace } from './right-sidebar-delegation-payload-parsers'
import type { WindowBusRpcHandlerMap } from './window-bus-client'

export const EDITOR_TAB_TRANSFER_RPC_NAMESPACE = 'editorTabTransfer'
export const EDITOR_TAB_TRANSFER_RECEIVE_METHOD = 'receiveEditorTab'
export const EDITOR_TAB_TRANSFER_SYNC_DRAFT_METHOD = 'syncMovedDraft'

function awaitEntityTabsSettled(worktreeId: string, fileId: string): Promise<void> {
  return new Promise((resolve) => afterPendingEntityTabs(worktreeId, fileId, resolve))
}

function isTargetWindowTransferBlocked(): boolean {
  if (isAuxiliaryWorkbenchWindow()) {
    return isAuxiliarySlotTransferBlocked(readCurrentWindowSlotKey())
  }
  return isPrimaryWorkbenchWindow() && isAnyPrimaryRedockAdoptionInFlight()
}

function targetUnavailableResult(): Extract<MoveEditorTabResult, { ok: false }> {
  return {
    ok: false,
    reason: 'target_unavailable',
    message: translate(
      'multiWindow.tabTransfer.targetNotReady',
      'The target window is still loading. Please try again.'
    )
  }
}

export async function handleReceiveMovedEditorTab(raw: unknown): Promise<MoveEditorTabResult> {
  const payload = parseMovedEditorTabPayload(raw)
  if (!payload) {
    return {
      ok: false,
      reason: 'invalid_payload',
      message: translate(
        'multiWindow.delegation.invalidRequest',
        'Could not complete this cross-window request.'
      )
    }
  }

  const initialState = useAppStore.getState()
  if (!initialState.workspaceSessionReady) {
    return {
      ok: false,
      reason: 'window_not_ready',
      message: translate(
        'multiWindow.tabTransfer.targetNotReady',
        'The target window is still loading. Please try again.'
      )
    }
  }
  if (isTargetWindowTransferBlocked()) {
    return targetUnavailableResult()
  }

  const {
    file,
    placementWorkspaceId,
    fileExecutionHostId,
    placementExecutionHostId,
    isPinned,
    dirtyDraftContent,
    viewState
  } = payload
  const inAuxiliaryWindow = isAuxiliaryWorkbenchWindow()
  const placementKnown = isKnownPrimaryWorkspace(
    initialState,
    placementWorkspaceId,
    placementExecutionHostId
  )
  const contentKnown =
    file.worktreeId === placementWorkspaceId ||
    Boolean(file.externalSshTargetId) ||
    isKnownPrimaryWorkspace(
      initialState,
      file.worktreeId,
      isClientLocalReadOnlyTab(file) ? undefined : fileExecutionHostId
    )
  if (
    (inAuxiliaryWindow &&
      (isFloatingWorkspaceId(placementWorkspaceId) || isFloatingWorkspaceId(file.worktreeId))) ||
    !placementKnown ||
    !contentKnown
  ) {
    return {
      ok: false,
      reason: 'workspace_unavailable',
      message: translate(
        'multiWindow.tabTransfer.workspaceUnavailable',
        'Target workspace is not available in the other window.'
      )
    }
  }

  const lockKey = buildEditorTabTransferLockKey({
    state: initialState,
    file,
    hostIdOverride: fileExecutionHostId
  })
  const releaseLock = acquireEditorTabTransferLock(lockKey)
  if (!releaseLock) {
    return {
      ok: false,
      reason: 'transfer_in_progress',
      message: translate(
        'multiWindow.tabTransfer.inProgress',
        'This file is already being moved between windows. Please try again.'
      )
    }
  }

  try {
    const canCarryDraft = canCarryTransferableTextDraft(file)
    const hasIncomingDirtyDraft = canCarryDraft && dirtyDraftContent !== undefined
    let preserveExistingDirtyDraft = false

    if (canCarryDraft) {
      const conflictCheck = await inspectTargetEditableConflicts({
        file,
        fileExecutionHostId,
        hasIncomingDirtyDraft,
        dirtyDraftContent,
        isTargetBlocked: isTargetWindowTransferBlocked,
        targetUnavailableResult
      })
      if (!conflictCheck.ok) {
        return conflictCheck.result
      }
      preserveExistingDirtyDraft = conflictCheck.preserveExistingDirtyDraft
    }

    if (isTargetWindowTransferBlocked()) {
      return targetUnavailableResult()
    }

    if (isPrimaryWorkbenchWindow()) {
      const activated = ensurePrimaryWorkspaceForMovedTab(
        placementWorkspaceId,
        placementExecutionHostId
      )
      if (!activated) {
        return {
          ok: false,
          reason: 'workspace_unavailable',
          message: translate(
            'multiWindow.tabTransfer.workspaceUnavailable',
            'Target workspace is not available in the other window.'
          )
        }
      }
    } else {
      syncAuxiliaryWorkspaceForTransfer(readCurrentWindowSlotKey(), payload)
    }

    const beforeOpenState = useAppStore.getState()
    const preExistingFileIds = new Set(beforeOpenState.openFiles.map((entry) => entry.id))
    const preExistingTabIds = new Set(
      (beforeOpenState.unifiedTabsByWorktree[placementWorkspaceId] ?? []).map((tab) => tab.id)
    )

    const fileId = openTransferredFileInTargetStore({
      file,
      placementWorkspaceId,
      fileExecutionHostId,
      preview: file.isPreview === true && !hasIncomingDirtyDraft && !isPinned
    })
    if (!fileId) {
      return {
        ok: false,
        reason: 'open_failed',
        message: translate(
          'multiWindow.tabTransfer.moveFailed',
          'Could not move this tab to the other window.'
        )
      }
    }

    await awaitEntityTabsSettled(placementWorkspaceId, fileId)

    const postOpenState = useAppStore.getState()
    const openedFile = postOpenState.openFiles.find((candidate) => candidate.id === fileId)
    const targetTabs = (postOpenState.unifiedTabsByWorktree[placementWorkspaceId] ?? []).filter(
      (tab) => tab.entityId === fileId
    )
    const blockedAfterOpen = isTargetWindowTransferBlocked()
    if (!openedFile || targetTabs.length === 0 || blockedAfterOpen) {
      if (openedFile && !preExistingFileIds.has(fileId)) {
        rollbackOrphanedOpenFile(fileId)
      }
      if (blockedAfterOpen) {
        return targetUnavailableResult()
      }
      return {
        ok: false,
        reason: 'open_failed',
        message: translate(
          'multiWindow.tabTransfer.moveFailed',
          'Could not move this tab to the other window.'
        )
      }
    }

    if (hasIncomingDirtyDraft && dirtyDraftContent !== undefined && !preserveExistingDirtyDraft) {
      if (file.lastKnownDiskSignature) {
        postOpenState.setLastKnownDiskSignature(fileId, file.lastKnownDiskSignature)
      }
      postOpenState.setEditorDraft(fileId, dirtyDraftContent)
      postOpenState.markFileDirty(fileId, true)
    }

    if (file.externalMutation && !preserveExistingDirtyDraft) {
      useAppStore.getState().setExternalMutation(fileId, file.externalMutation)
    }

    const finalOpenedFile =
      useAppStore.getState().openFiles.find((candidate) => candidate.id === fileId) ?? openedFile
    applyMovedViewState(finalOpenedFile, viewState)

    if (isPinned) {
      pinMovedTargetTab({ placementWorkspaceId, fileId, preExistingTabIds })
    }

    return { ok: true, fileId }
  } finally {
    releaseLock()
  }
}

export async function handleSyncMovedEditorDraft(raw: unknown): Promise<{ readonly ok: boolean }> {
  const payload = parseSyncMovedDraftPayload(raw)
  if (!payload || isTargetWindowTransferBlocked()) {
    return { ok: false }
  }
  // Flush target frames and debounced views (e.g., TipTap 300ms serialization) before checking divergence.
  const flushed = await flushEditorFrames(useAppStore.getState(), payload.fileId)
  if (!flushed) {
    return { ok: false }
  }
  flushClosingEditorBuffers(useAppStore.getState(), [payload.fileId])
  if (isTargetWindowTransferBlocked()) {
    return { ok: false }
  }
  const state = useAppStore.getState()
  const file = state.openFiles.find((candidate) => candidate.id === payload.fileId)
  if (
    !file ||
    !canCarryTransferableTextDraft(file) ||
    hasEditorBytesDraft(file.id) ||
    hasPendingEditorBufferChange(state, file.id)
  ) {
    return { ok: false }
  }
  if (
    state.editorDrafts[file.id] !== payload.expectedDraft ||
    (payload.expectedDraft === undefined && file.isDirty)
  ) {
    return { ok: false }
  }
  if (payload.pinWorkspace && isAuxiliaryWorkbenchWindow()) {
    syncAuxiliaryWorkspaceForTransfer(readCurrentWindowSlotKey(), {
      placementWorkspaceId: payload.pinWorkspace.placementWorkspaceId,
      placementExecutionHostId: payload.pinWorkspace.placementExecutionHostId,
      willDeactivatePrimaryWorkspace: true
    })
  }
  if (payload.lastKnownDiskSignature) {
    state.setLastKnownDiskSignature(file.id, payload.lastKnownDiskSignature)
  }
  state.setEditorDraft(file.id, payload.nextDraft)
  state.markFileDirty(file.id, true)
  if (payload.externalMutation) {
    useAppStore.getState().setExternalMutation(file.id, payload.externalMutation)
  }
  return { ok: true }
}

export const EDITOR_TAB_TRANSFER_HANDLERS: WindowBusRpcHandlerMap = {
  [EDITOR_TAB_TRANSFER_RECEIVE_METHOD]: (raw: unknown) => handleReceiveMovedEditorTab(raw),
  [EDITOR_TAB_TRANSFER_SYNC_DRAFT_METHOD]: (raw: unknown) => handleSyncMovedEditorDraft(raw)
}
