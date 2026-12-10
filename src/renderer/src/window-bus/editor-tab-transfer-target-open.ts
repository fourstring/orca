import { captureEditorFileOperationProvenance } from '@/lib/editor/file-operations/editor-file-operation-provenance'
import { isClientLocalReadOnlyTab } from '@/lib/files/access/local-file-access'
import { findFolderWorkspaceOwner } from '@/lib/workspace/ownership/folder-workspace-runtime-owner'
import { runtimeEnvironmentIdForWorkspaceOwner } from '@/lib/workspace/ownership/resolve-owner'
import { useAppStore } from '@/store/index'
import {
  buildDiffEditorFileId,
  canReuseLocalWslAlias,
  isSameEditorOwner,
  resolveEditorFileIdForOwner
} from '@/store/slices/editor/file-ids/editor-file-ids'
import {
  editorOpenOwner,
  qualifyEditorContentId
} from '@/store/slices/editor/git/editor-open-owner'
import {
  toBranchCompareSnapshot,
  toCommitCompareSnapshot
} from '@/store/slices/editor/git/git-status-reconciliation'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { AppState } from '@/store/types'
import { selectFolderWorkspaces } from '@/store/workspaces/catalog/workspace-record-fields'
import {
  parseExecutionHostId,
  toSshExecutionHostId,
  type ExecutionHostId
} from '../../../shared/execution-host/execution-host'
import { parseWorkspaceKey } from '../../../shared/workspace/identity/workspace-scope'
import type { TransferableOpenFile } from './editor-tab-transfer-payload'

export function captureTransferredFileProvenance(
  state: AppState,
  file: TransferableOpenFile,
  fileExecutionHostId: ExecutionHostId | undefined
): OpenFile['operationProvenance'] {
  // Client-local read-only tabs (logs/transcripts) must never inherit SSH/runtime workspace provenance.
  if (isClientLocalReadOnlyTab(file)) {
    return undefined
  }
  // External SSH paths outside a worktree carry externalSshTargetId directly; only capture worktree provenance when the route matches.
  const suppressFallback = file.runtimeEnvironmentId === null
  try {
    const captured = captureEditorFileOperationProvenance(
      state,
      file.worktreeId,
      suppressFallback ? null : file.runtimeEnvironmentId,
      suppressFallback || file.runtimeEnvironmentId !== undefined,
      fileExecutionHostId
    )
    if (
      file.externalSshTargetId &&
      captured.generation.route.executionHostId !== toSshExecutionHostId(file.externalSshTargetId)
    ) {
      return undefined
    }
    return captured
  } catch {
    return undefined
  }
}

export function resolveTransferredRuntimeEnvironmentId(
  state: AppState,
  file: TransferableOpenFile,
  provenance: OpenFile['operationProvenance'],
  fileExecutionHostId?: ExecutionHostId
): string | null | undefined {
  if (provenance) {
    return provenance.generation.route.runtimeEnvironmentId
  }
  if (file.runtimeEnvironmentId !== undefined) {
    return file.runtimeEnvironmentId
  }
  if (isClientLocalReadOnlyTab(file)) {
    return null
  }
  const parsedHost = fileExecutionHostId ? parseExecutionHostId(fileExecutionHostId) : null
  if (parsedHost?.kind === 'runtime') {
    return parsedHost.id
  }
  const owner = runtimeEnvironmentIdForWorkspaceOwner(state, {
    workspaceId: file.worktreeId,
    hostId: fileExecutionHostId
  })
  return owner.kind === 'resolved' ? owner.environmentId : undefined
}

function resolveWorktreeRootPathForDiff(
  state: AppState,
  file: TransferableOpenFile,
  fileExecutionHostId: ExecutionHostId | undefined
): string {
  const scope = parseWorkspaceKey(file.worktreeId)
  if (scope?.type === 'folder') {
    const owner = findFolderWorkspaceOwner(state, scope.folderWorkspaceId, fileExecutionHostId)
    const folder = owner
      ? selectFolderWorkspaces(state).find((entry) => entry === owner)
      : undefined
    if (folder?.folderPath) {
      return folder.folderPath
    }
  } else {
    const wt = state.getKnownWorktreeById(file.worktreeId, fileExecutionHostId)
    if (wt?.path) {
      return wt.path
    }
  }
  const normFile = file.filePath.replace(/\\/g, '/')
  const normRel = file.relativePath.replace(/\\/g, '/').replace(/^\/+/, '')
  if (normRel.length > 0 && normFile.endsWith(`/${normRel}`)) {
    return file.filePath.slice(0, file.filePath.length - normRel.length - 1)
  }
  return file.filePath
}

function resolveTargetMarkdownSourceFileId(
  state: AppState,
  file: TransferableOpenFile,
  resolvedRuntimeEnvId: string | null | undefined
): string {
  const existingEdit = state.openFiles.find(
    (candidate) =>
      candidate.mode === 'edit' &&
      isSameEditorOwner(candidate, file.worktreeId, resolvedRuntimeEnvId) &&
      (candidate.filePath === file.filePath ||
        canReuseLocalWslAlias(state, candidate, file, resolvedRuntimeEnvId))
  )
  if (existingEdit) {
    return existingEdit.id
  }
  return resolveEditorFileIdForOwner(state, file.filePath, file.worktreeId, resolvedRuntimeEnvId, [
    'edit'
  ])
}

/** Opens a transferred file through Orca's canonical mode-specific store action so IDs, labels, and provenance stay intact. */
export function openTransferredFileInTargetStore(args: {
  file: TransferableOpenFile
  placementWorkspaceId: string
  fileExecutionHostId: ExecutionHostId | undefined
  preview: boolean
}): string | null {
  const { file, placementWorkspaceId, fileExecutionHostId, preview } = args
  const state = useAppStore.getState()
  const provenance = captureTransferredFileProvenance(state, file, fileExecutionHostId)

  if (file.mode === 'edit') {
    return state.openFile(
      {
        ...file,
        ...(provenance ? { operationProvenance: provenance } : {}),
        ...(file.readOnly === true ? { lastKnownDiskSignature: undefined } : {})
      },
      {
        preview,
        selection: 'focus',
        ...(placementWorkspaceId !== file.worktreeId ? { placementWorkspaceId } : {}),
        ...(provenance && fileExecutionHostId ? { executionHostId: fileExecutionHostId } : {}),
        ...(file.runtimeEnvironmentId === null ? { suppressActiveRuntimeFallback: true } : {})
      }
    )
  }

  if (file.mode === 'markdown-preview') {
    const resolvedRuntimeEnvId = resolveTransferredRuntimeEnvironmentId(
      state,
      file,
      provenance,
      fileExecutionHostId
    )
    const sourceFileId = resolveTargetMarkdownSourceFileId(state, file, resolvedRuntimeEnvId)
    const opened = state.openMarkdownPreview(
      {
        filePath: file.filePath,
        relativePath: file.relativePath,
        worktreeId: file.worktreeId,
        language: file.language,
        runtimeEnvironmentId: resolvedRuntimeEnvId,
        externalSshTargetId: file.externalSshTargetId,
        terminalArtifactGrantId: file.terminalArtifactGrantId,
        readOnly: file.readOnly,
        ...(provenance ? { operationProvenance: provenance } : {})
      },
      {
        sourceFileId,
        anchor: file.markdownPreviewAnchor,
        ...(placementWorkspaceId !== file.worktreeId ? { placementWorkspaceId } : {})
      }
    )
    return opened ? `markdown-preview::${sourceFileId}` : null
  }

  if (file.mode === 'diff' && file.diffSource) {
    const ownerOpts = {
      ...(placementWorkspaceId !== file.worktreeId ? { placementWorkspaceId } : {}),
      ...(provenance && fileExecutionHostId ? { executionHostId: fileExecutionHostId } : {}),
      ...(file.runtimeEnvironmentId !== undefined
        ? { runtimeEnvironmentId: file.runtimeEnvironmentId }
        : {}),
      preview
    }
    try {
      const contentOwner = editorOpenOwner(state, file.worktreeId, ownerOpts)
      const ownerHostId =
        contentOwner.operationProvenance?.generation.route.executionHostId ?? undefined
      if (file.diffSource === 'unstaged' || file.diffSource === 'staged') {
        const expectedId = qualifyEditorContentId(
          buildDiffEditorFileId(
            file.worktreeId,
            file.diffSource,
            file.relativePath,
            contentOwner.runtimeEnvironmentId
          ),
          undefined,
          ownerHostId
        )
        state.openDiff(
          file.worktreeId,
          file.filePath,
          file.relativePath,
          file.language,
          file.diffSource === 'staged',
          {
            ...ownerOpts,
            selection: 'focus',
            ...(file.branchOldPath ? { oldPath: file.branchOldPath } : {})
          }
        )
        return expectedId
      }
      const worktreePath = resolveWorktreeRootPathForDiff(state, file, fileExecutionHostId)
      if (file.diffSource === 'branch' && file.branchCompare) {
        const snap = toBranchCompareSnapshot(file.branchCompare)
        const expectedId = qualifyEditorContentId(
          `${file.worktreeId}::diff::branch::${file.branchCompare.baseRef}::${snap.compareVersion}::${file.relativePath}`,
          contentOwner.runtimeEnvironmentId,
          ownerHostId
        )
        state.openBranchDiff(
          file.worktreeId,
          worktreePath,
          {
            path: file.relativePath,
            ...(file.branchOldPath ? { oldPath: file.branchOldPath } : {}),
            status: 'modified'
          },
          file.branchCompare,
          file.language,
          ownerOpts
        )
        return expectedId
      }
      if (file.diffSource === 'commit' && file.commitCompare) {
        const snap = toCommitCompareSnapshot(file.commitCompare)
        const expectedId = qualifyEditorContentId(
          `${file.worktreeId}::diff::commit::${snap.compareVersion}::${file.relativePath}`,
          contentOwner.runtimeEnvironmentId,
          ownerHostId
        )
        state.openCommitDiff(
          file.worktreeId,
          worktreePath,
          {
            path: file.relativePath,
            ...(file.branchOldPath ? { oldPath: file.branchOldPath } : {}),
            status: 'modified'
          },
          file.commitCompare,
          file.language,
          ownerOpts
        )
        return expectedId
      }
    } catch {
      return null
    }
  }
  return null
}
