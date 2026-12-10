import { hasEditorBytesDraft } from '@/components/editor/save/bytes/editor-bytes-documents'
import {
  flushClosingEditorBuffers,
  flushEditorFrames,
  hasEditorFrameFlush,
  hasPendingEditorBufferChange
} from '@/components/editor/save/flush/editor-pending-flush'
import { translate } from '@/i18n/i18n'
import { getOpenFileExecutionHostId } from '@/lib/workspace/ownership/unified-tab-host-ownership'
import { useAppStore } from '@/store/index'
import {
  editorBufferIdentityOf,
  editorBufferOwnerPathKey
} from '@/store/slices/editor/buffers/editor-buffer-identity'
import {
  buildOwnedEditorFileId,
  canReuseLocalWslAlias,
  isSameEditorOwner
} from '@/store/slices/editor/file-ids/editor-file-ids'
import { shouldHydrateWithOwnedEditorFileId } from '@/store/slices/editor/file-ids/hydrated-editor-file-ids'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { AppState } from '@/store/types'
import type { ExecutionHostId } from '../../../shared/execution-host/execution-host'
import type { AuxiliaryEditorDeckRecord } from '../../../shared/multi-window/auxiliary-editor-deck-types'
import type { PersistedOpenFile } from '../../../shared/workspace-session/workspace-session-state-types'
import type { MoveEditorTabResult, TransferableOpenFile } from './editor-tab-transfer-payload'
import { isKnownPrimaryWorkspace } from './right-sidebar-delegation-payload-parsers'
import {
  captureTransferredFileProvenance,
  resolveTransferredRuntimeEnvironmentId
} from './editor-tab-transfer-target-open'

/** Finds every editable open file in target that shares the physical backing file (across workspaces, WSL aliases, and Windows drive-case). */
export function findMatchingTargetEditableFiles(
  state: AppState,
  file: TransferableOpenFile,
  fileExecutionHostId: ExecutionHostId | undefined
): OpenFile[] {
  const provenance = captureTransferredFileProvenance(state, file, fileExecutionHostId)
  const resolvedRuntimeEnvId = resolveTransferredRuntimeEnvironmentId(
    state,
    file,
    provenance,
    fileExecutionHostId
  )
  const probe: OpenFile = {
    ...file,
    id: '__transfer_probe__',
    isDirty: false,
    mode: 'edit',
    runtimeEnvironmentId: resolvedRuntimeEnvId,
    ...(provenance ? { operationProvenance: provenance } : {})
  }
  const incomingIdentity = editorBufferIdentityOf(probe, state)
  const incomingOwner = {
    environmentId: resolvedRuntimeEnvId?.trim() || null,
    hostId: fileExecutionHostId ?? getOpenFileExecutionHostId(probe)
  }
  const incomingPathKey = editorBufferOwnerPathKey(file.filePath, incomingOwner)

  return state.openFiles.filter((candidate) => {
    const editableCandidate =
      candidate.mode === 'edit' ||
      (candidate.mode === 'diff' && candidate.diffSource === 'unstaged')
    if (!editableCandidate || candidate.readOnly === true) {
      return false
    }
    if (
      isSameEditorOwner(candidate, file.worktreeId, resolvedRuntimeEnvId) &&
      (candidate.filePath === file.filePath ||
        canReuseLocalWslAlias(state, candidate, probe, resolvedRuntimeEnvId))
    ) {
      return true
    }
    if (canReuseLocalWslAlias(state, candidate, probe, resolvedRuntimeEnvId)) {
      return true
    }
    if (incomingIdentity !== null) {
      const candidateIdentity = editorBufferIdentityOf({ ...candidate, mode: 'edit' }, state)
      if (candidateIdentity?.key === incomingIdentity.key) {
        return true
      }
    }
    const candidateOwner = {
      environmentId: candidate.runtimeEnvironmentId?.trim() || null,
      hostId: getOpenFileExecutionHostId(candidate)
    }
    return (
      candidateOwner.environmentId === incomingOwner.environmentId &&
      candidateOwner.hostId === incomingOwner.hostId &&
      editorBufferOwnerPathKey(candidate.filePath, candidateOwner) === incomingPathKey
    )
  })
}

export type TargetConflictCheckOutcome =
  | { readonly ok: true; readonly preserveExistingDirtyDraft: boolean }
  | { readonly ok: false; readonly result: Extract<MoveEditorTabResult, { ok: false }> }

export async function inspectTargetEditableConflicts(args: {
  file: TransferableOpenFile
  fileExecutionHostId: ExecutionHostId | undefined
  hasIncomingDirtyDraft: boolean
  dirtyDraftContent: string | undefined
  isTargetBlocked: () => boolean
  targetUnavailableResult: () => Extract<MoveEditorTabResult, { ok: false }>
}): Promise<TargetConflictCheckOutcome> {
  const {
    file,
    fileExecutionHostId,
    hasIncomingDirtyDraft,
    dirtyDraftContent,
    isTargetBlocked,
    targetUnavailableResult
  } = args

  const matchingEditable = findMatchingTargetEditableFiles(
    useAppStore.getState(),
    file,
    fileExecutionHostId
  )
  let preserveExistingDirtyDraft = false

  for (const candidate of matchingEditable) {
    const curState = useAppStore.getState()
    const mayBeDirty =
      candidate.isDirty ||
      candidate.id in curState.editorDrafts ||
      hasEditorBytesDraft(candidate.id) ||
      hasPendingEditorBufferChange(curState, candidate.id) ||
      hasEditorFrameFlush(curState, candidate.id)
    if (!mayBeDirty) {
      continue
    }
    const targetFlushed = await flushEditorFrames(curState, candidate.id)
    if (!targetFlushed) {
      return {
        ok: false,
        result: {
          ok: false,
          reason: 'flush_failed',
          message: translate(
            'multiWindow.tabTransfer.flushFailed',
            'Could not flush pending edits before moving this tab. Save your changes and try again.'
          )
        }
      }
    }
    flushClosingEditorBuffers(useAppStore.getState(), [candidate.id])
    if (isTargetBlocked()) {
      return { ok: false, result: targetUnavailableResult() }
    }
    const liveState = useAppStore.getState()
    const liveCandidate = liveState.openFiles.find((entry) => entry.id === candidate.id)
    const targetDraft = liveState.editorDrafts[candidate.id]
    const targetOpaqueDirty =
      hasEditorBytesDraft(candidate.id) ||
      hasPendingEditorBufferChange(liveState, candidate.id) ||
      (liveCandidate?.isDirty === true && targetDraft === undefined)
    if (targetOpaqueDirty) {
      if (hasIncomingDirtyDraft) {
        const label = file.relativePath || file.filePath
        return {
          ok: false,
          result: {
            ok: false,
            reason: 'conflicting_dirty_draft',
            message: translate(
              'multiWindow.tabTransfer.conflictingDirtyDraft',
              'The other window already has unsaved changes for "{{file}}". Save or discard them before moving this tab.',
              { file: label }
            )
          }
        }
      }
      preserveExistingDirtyDraft = true
    } else if (targetDraft !== undefined) {
      if (hasIncomingDirtyDraft && targetDraft !== dirtyDraftContent) {
        const label = file.relativePath || file.filePath
        return {
          ok: false,
          result: {
            ok: false,
            reason: 'conflicting_dirty_draft',
            message: translate(
              'multiWindow.tabTransfer.conflictingDirtyDraft',
              'The other window already has unsaved changes for "{{file}}". Save or discard them before moving this tab.',
              { file: label }
            )
          }
        }
      }
      if (!hasIncomingDirtyDraft) {
        preserveExistingDirtyDraft = true
      }
    }
  }

  return { ok: true, preserveExistingDirtyDraft }
}

/** Shared-buffer conflict check for redock/stranded adoption so primary's unsaved edits are never overwritten across workspaces/WSL/drive-case/bytes. */
export async function inspectPrimaryDraftConflictForRedock(args: {
  file: TransferableOpenFile
  incomingDirtyDraft: string | undefined
}): Promise<{ readonly hadExistingDirty: boolean; readonly hasConflict: boolean }> {
  const { file, incomingDirtyDraft } = args
  const matchingEditable = findMatchingTargetEditableFiles(useAppStore.getState(), file, undefined)
  let hadExistingDirty = false
  let hasConflict = false

  for (const candidate of matchingEditable) {
    const curState = useAppStore.getState()
    const mayBeDirty =
      candidate.isDirty ||
      candidate.id in curState.editorDrafts ||
      hasEditorBytesDraft(candidate.id) ||
      hasPendingEditorBufferChange(curState, candidate.id) ||
      hasEditorFrameFlush(curState, candidate.id)
    if (!mayBeDirty) {
      continue
    }
    const flushed = await flushEditorFrames(curState, candidate.id)
    flushClosingEditorBuffers(useAppStore.getState(), [candidate.id])
    const liveState = useAppStore.getState()
    const liveCandidate = liveState.openFiles.find((entry) => entry.id === candidate.id)
    const targetDraft = liveState.editorDrafts[candidate.id]
    const targetOpaqueDirty =
      !flushed ||
      hasEditorBytesDraft(candidate.id) ||
      hasPendingEditorBufferChange(liveState, candidate.id) ||
      (liveCandidate?.isDirty === true && targetDraft === undefined)
    if (targetOpaqueDirty) {
      hadExistingDirty = true
      if (incomingDirtyDraft !== undefined) {
        hasConflict = true
      }
    } else if (targetDraft !== undefined) {
      hadExistingDirty = true
      if (incomingDirtyDraft !== undefined && targetDraft !== incomingDirtyDraft) {
        hasConflict = true
      }
    }
  }

  return { hadExistingDirty, hasConflict }
}

/** Resolves each persisted deck file's own placement workspaces without bleeding bare paths across distinct owners/hosts. */
export function createDeckPlacementResolver(
  deck: AuxiliaryEditorDeckRecord
): (state: AppState, pf: PersistedOpenFile, worktreeId: string) => string[] {
  const placementsByEntityId = new Map<string, Set<string>>()
  for (const [placementWs, tabs] of Object.entries(deck.deckTabsByWorkspace)) {
    for (const tab of tabs) {
      if (tab.contentType === 'editor') {
        const set = placementsByEntityId.get(tab.entityId) ?? new Set<string>()
        set.add(placementWs)
        placementsByEntityId.set(tab.entityId, set)
      }
    }
  }
  const bareOwnerByPath = new Map<string, string>()
  for (const [workspaceKey, files] of Object.entries(deck.deckOpenFilesByWorkspace)) {
    for (const pf of files) {
      const wtId = pf.worktreeId || workspaceKey
      const ownedId = buildOwnedEditorFileId(pf.filePath, wtId, pf.runtimeEnvironmentId)
      if (
        shouldHydrateWithOwnedEditorFileId(wtId, pf.runtimeEnvironmentId) ||
        placementsByEntityId.has(ownedId)
      ) {
        continue
      }
      const barePlacements = placementsByEntityId.get(pf.filePath)
      const prevOwner = bareOwnerByPath.get(pf.filePath)
      if (
        prevOwner === undefined ||
        (!barePlacements?.has(prevOwner) && barePlacements?.has(wtId))
      ) {
        bareOwnerByPath.set(pf.filePath, wtId)
      }
    }
  }
  return (state, pf, worktreeId) => {
    const ownedId = buildOwnedEditorFileId(pf.filePath, worktreeId, pf.runtimeEnvironmentId)
    const usesOwnedId =
      shouldHydrateWithOwnedEditorFileId(worktreeId, pf.runtimeEnvironmentId) ||
      placementsByEntityId.has(ownedId) ||
      bareOwnerByPath.get(pf.filePath) !== worktreeId
    const entityId = usesOwnedId ? ownedId : pf.filePath
    const known = [...(placementsByEntityId.get(entityId) ?? [])].filter((ws) =>
      isKnownPrimaryWorkspace(state, ws)
    )
    return known.length > 0 ? known : [worktreeId]
  }
}
