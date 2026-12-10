import type {
  EditorViewMode,
  MarkdownViewMode,
  OpenFile
} from '@/store/slices/editor/types/open-file'
import type { DiffSource } from '../../../shared/editor/views/editor-tab-view-types'
import type { ExecutionHostId } from '../../../shared/execution-host/execution-host'
import { ORCA_MULTI_WINDOW_ENABLED } from '../../../shared/multi-window/multi-window-switch'
import { isFloatingWorkspaceId } from '../../../shared/workspace/identity/floating-workspace-worktree'
import {
  isNonEmptyStr,
  isPlainObject,
  isSingleFileDiffSource,
  parseMovedEditorTabViewState,
  parseOptionalHostId,
  parseSyncMovedDraftPayload,
  parseTransferableFile
} from './editor-tab-transfer-file-parser'

export {
  applyMovedViewState,
  captureMovedViewState,
  markdownDocumentStateKey
} from './editor-tab-transfer-view-state'
export { isSingleFileDiffSource, parseSyncMovedDraftPayload }

export type EditorTabTransferDirection = 'to-auxiliary' | 'to-primary'
export type TransferableSingleFileDiffSource = Extract<
  DiffSource,
  'unstaged' | 'staged' | 'branch' | 'commit'
>
export type TransferableEditorMode = 'edit' | 'markdown-preview' | 'diff'
export type TransferableOpenFile = Omit<
  OpenFile,
  | 'id'
  | 'isDirty'
  | 'operationProvenance'
  | 'mirroredFromRuntimeSession'
  | 'pendingOwnerMigration'
  | 'pendingSelfMoveEcho'
  | 'mode'
  | 'diffSource'
  | 'checkRunDetails'
  | 'conflictReview'
  | 'combinedAlternate'
  | 'combinedAreaFilter'
  | 'branchEntriesSnapshot'
  | 'commitEntriesSnapshot'
  | 'uncommittedEntriesSnapshot'
  | 'skippedConflicts'
> & {
  mode: TransferableEditorMode
  diffSource?: TransferableSingleFileDiffSource
}

export type MovedEditorTabViewState = {
  markdownViewMode?: MarkdownViewMode
  markdownRichModeSizeOverride?: boolean
  editorViewMode?: EditorViewMode
  editorCursorLine?: number
  markdownFrontmatterVisible?: boolean
  markdownTableOfContentsVisible?: boolean
}

export type MovedEditorTabPayload = {
  file: TransferableOpenFile
  placementWorkspaceId: string
  fileExecutionHostId?: ExecutionHostId
  placementExecutionHostId?: ExecutionHostId
  isPinned?: boolean
  dirtyDraftContent?: string
  viewState?: MovedEditorTabViewState
  willDeactivatePrimaryWorkspace?: boolean
  primaryActiveWorktreeId?: string | null
  primaryActiveExecutionHostId?: ExecutionHostId | null
}

export type SyncMovedDraftPayload = {
  fileId: string
  expectedDraft?: string
  nextDraft: string
  lastKnownDiskSignature?: string
  externalMutation?: 'deleted' | 'renamed' | 'changed'
  pinWorkspace?: {
    placementWorkspaceId: string
    placementExecutionHostId?: ExecutionHostId
  }
}

export type MoveEditorTabFailureReason =
  | 'invalid_payload'
  | 'window_not_ready'
  | 'workspace_unavailable'
  | 'conflicting_dirty_draft'
  | 'target_unavailable'
  | 'transfer_in_progress'
  | 'flush_failed'
  | 'open_failed'

export type MoveEditorTabResult =
  | { readonly ok: true; readonly fileId: string }
  | { readonly ok: false; readonly reason: MoveEditorTabFailureReason; readonly message: string }

export function canCarryTransferableTextDraft(
  file: Pick<OpenFile, 'mode' | 'diffSource' | 'readOnly' | 'csvPreviewOnly'>
): boolean {
  if (file.readOnly === true || file.csvPreviewOnly === true) {
    return false
  }
  return file.mode === 'edit' || (file.mode === 'diff' && file.diffSource === 'unstaged')
}

export function isTransferableEditorFileTab(
  file: Pick<
    OpenFile,
    | 'id'
    | 'filePath'
    | 'language'
    | 'worktreeId'
    | 'mode'
    | 'diffSource'
    | 'branchCompare'
    | 'commitCompare'
  >,
  placementWorkspaceId: string,
  direction: EditorTabTransferDirection
): boolean {
  if (!ORCA_MULTI_WINDOW_ENABLED || typeof window === 'undefined') {
    return false
  }
  const windowsApi = window.api?.windows
  // Auxiliary windows report canDetachWindows=false (only primary detaches) while still owning a live bus peer.
  const supported =
    direction === 'to-auxiliary'
      ? windowsApi?.canDetachWindows === true
      : windowsApi?.bootstrap?.role === 'auxiliary-workbench'
  if (
    !supported ||
    file.language === 'simulator' ||
    file.id.startsWith('html-preview::') ||
    file.filePath.startsWith('html-preview::')
  ) {
    return false
  }
  if (
    direction === 'to-auxiliary' &&
    (isFloatingWorkspaceId(placementWorkspaceId) || isFloatingWorkspaceId(file.worktreeId))
  ) {
    return false
  }
  if (file.mode === 'edit' || file.mode === 'markdown-preview') {
    return true
  }
  if (file.mode === 'diff' && isSingleFileDiffSource(file.diffSource)) {
    if (file.diffSource === 'branch') {
      return Boolean(file.branchCompare)
    }
    if (file.diffSource === 'commit') {
      return Boolean(file.commitCompare)
    }
    return true
  }
  return false
}

export function sanitizeTransferableFile(file: OpenFile): TransferableOpenFile | null {
  if (file.mode !== 'edit' && file.mode !== 'markdown-preview' && file.mode !== 'diff') {
    return null
  }
  if (file.mode === 'diff' && !isSingleFileDiffSource(file.diffSource)) {
    return null
  }
  const base: TransferableOpenFile = {
    filePath: file.filePath,
    relativePath: file.relativePath,
    worktreeId: file.worktreeId,
    language: file.language,
    mode: file.mode,
    ...(file.runtimeEnvironmentId !== undefined
      ? { runtimeEnvironmentId: file.runtimeEnvironmentId }
      : {}),
    ...(isNonEmptyStr(file.externalSshTargetId)
      ? { externalSshTargetId: file.externalSshTargetId }
      : {}),
    ...(isNonEmptyStr(file.terminalArtifactGrantId)
      ? { terminalArtifactGrantId: file.terminalArtifactGrantId }
      : {}),
    ...(isNonEmptyStr(file.lspExternalDefinitionToken)
      ? { lspExternalDefinitionToken: file.lspExternalDefinitionToken }
      : {}),
    ...(file.isPreview === true ? { isPreview: true } : {}),
    ...(file.externalMutation ? { externalMutation: file.externalMutation } : {}),
    ...(file.lastKnownDiskSignature !== undefined
      ? { lastKnownDiskSignature: file.lastKnownDiskSignature }
      : {}),
    ...(file.readOnly === true ? { readOnly: true } : {}),
    ...(file.csvPreviewOnly === true ? { csvPreviewOnly: true } : {}),
    ...(file.liveTail === true && file.readOnly === true ? { liveTail: true } : {})
  }
  if (file.mode === 'edit') {
    return {
      ...base,
      ...(file.isUntitled === true ? { isUntitled: true } : {}),
      ...(file.deleteUntouchedOnClose !== undefined
        ? { deleteUntouchedOnClose: file.deleteUntouchedOnClose }
        : {}),
      ...(file.conflict ? { conflict: { ...file.conflict } } : {})
    }
  }
  if (file.mode === 'markdown-preview') {
    return {
      ...base,
      ...(isNonEmptyStr(file.markdownPreviewSourceFileId)
        ? { markdownPreviewSourceFileId: file.markdownPreviewSourceFileId }
        : {}),
      ...(typeof file.markdownPreviewAnchor === 'string'
        ? { markdownPreviewAnchor: file.markdownPreviewAnchor }
        : {})
    }
  }
  if (!isSingleFileDiffSource(file.diffSource)) {
    return null
  }
  return {
    ...base,
    diffSource: file.diffSource,
    ...(file.branchCompare ? { branchCompare: { ...file.branchCompare } } : {}),
    ...(file.commitCompare ? { commitCompare: { ...file.commitCompare } } : {}),
    ...(typeof file.branchOldPath === 'string' ? { branchOldPath: file.branchOldPath } : {})
  }
}

export function parseMovedEditorTabPayload(raw: unknown): MovedEditorTabPayload | null {
  if (!isPlainObject(raw) || !isNonEmptyStr(raw.placementWorkspaceId)) {
    return null
  }
  if (typeof raw.reopenId === 'string' && raw.reopenId.startsWith('html-preview::')) {
    return null
  }
  const file = parseTransferableFile(raw.file)
  if (!file) {
    return null
  }
  const fileHost = parseOptionalHostId(raw.fileExecutionHostId)
  const placementHost = parseOptionalHostId(raw.placementExecutionHostId)
  if (!fileHost.ok || !placementHost.ok) {
    return null
  }
  let primaryActiveExecutionHostId: ExecutionHostId | null | undefined
  if (raw.primaryActiveExecutionHostId === null) {
    primaryActiveExecutionHostId = null
  } else if (raw.primaryActiveExecutionHostId !== undefined) {
    const parsedPrimaryHost = parseOptionalHostId(raw.primaryActiveExecutionHostId)
    if (!parsedPrimaryHost.ok) {
      return null
    }
    primaryActiveExecutionHostId = parsedPrimaryHost.value
  }
  const dirtyDraftContent =
    typeof raw.dirtyDraftContent === 'string' && canCarryTransferableTextDraft(file)
      ? raw.dirtyDraftContent
      : undefined
  const viewState = parseMovedEditorTabViewState(raw.viewState)
  return {
    file,
    placementWorkspaceId: raw.placementWorkspaceId,
    ...(fileHost.value !== undefined ? { fileExecutionHostId: fileHost.value } : {}),
    ...(placementHost.value !== undefined ? { placementExecutionHostId: placementHost.value } : {}),
    ...(typeof raw.isPinned === 'boolean' ? { isPinned: raw.isPinned } : {}),
    ...(dirtyDraftContent !== undefined ? { dirtyDraftContent } : {}),
    ...(viewState !== undefined ? { viewState } : {}),
    ...(typeof raw.willDeactivatePrimaryWorkspace === 'boolean'
      ? { willDeactivatePrimaryWorkspace: raw.willDeactivatePrimaryWorkspace }
      : {}),
    ...(raw.primaryActiveWorktreeId === null || typeof raw.primaryActiveWorktreeId === 'string'
      ? { primaryActiveWorktreeId: raw.primaryActiveWorktreeId }
      : {}),
    ...(primaryActiveExecutionHostId !== undefined ? { primaryActiveExecutionHostId } : {})
  }
}
