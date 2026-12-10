import type { EditorViewMode, MarkdownViewMode } from '@/store/slices/editor/types/open-file'
import type {
  BranchCompareSnapshot,
  CommitCompareSnapshot,
  DiffSource,
  OpenConflictMetadata
} from '../../../shared/editor/views/editor-tab-view-types'
import {
  parseExecutionHostId,
  type ExecutionHostId
} from '../../../shared/execution-host/execution-host'
import type {
  GitConflictKind,
  GitConflictResolutionStatus,
  GitConflictStatusSource
} from '../../../shared/git/status/git-status-types'
import type {
  MovedEditorTabViewState,
  SyncMovedDraftPayload,
  TransferableOpenFile,
  TransferableSingleFileDiffSource
} from './editor-tab-transfer-payload'

export const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
export const isNonEmptyStr = (v: unknown): v is string =>
  typeof v === 'string' && v.trim().length > 0
const isNullableStr = (v: unknown): v is string | null => v === null || typeof v === 'string'
export const isExternalMutation = (v: unknown): v is 'deleted' | 'renamed' | 'changed' =>
  v === 'deleted' || v === 'renamed' || v === 'changed'
const isMarkdownViewMode = (v: unknown): v is MarkdownViewMode =>
  v === 'source' || v === 'rich' || v === 'preview'
const isEditorViewMode = (v: unknown): v is EditorViewMode => v === 'edit' || v === 'changes'

export function isSingleFileDiffSource(v: unknown): v is TransferableSingleFileDiffSource {
  return (
    v === ('unstaged' satisfies DiffSource) ||
    v === ('staged' satisfies DiffSource) ||
    v === ('branch' satisfies DiffSource) ||
    v === ('commit' satisfies DiffSource)
  )
}

function parseBranchCompare(v: unknown): BranchCompareSnapshot | null {
  if (
    !isPlainObject(v) ||
    typeof v.baseRef !== 'string' ||
    !isNullableStr(v.baseOid) ||
    typeof v.compareRef !== 'string' ||
    !isNullableStr(v.headOid) ||
    !isNullableStr(v.mergeBase) ||
    typeof v.compareVersion !== 'string'
  ) {
    return null
  }
  return {
    baseRef: v.baseRef,
    baseOid: v.baseOid,
    compareRef: v.compareRef,
    headOid: v.headOid,
    mergeBase: v.mergeBase,
    compareVersion: v.compareVersion
  }
}

function parseCommitCompare(v: unknown): CommitCompareSnapshot | null {
  if (
    !isPlainObject(v) ||
    typeof v.commitOid !== 'string' ||
    !isNullableStr(v.parentOid) ||
    typeof v.compareRef !== 'string' ||
    typeof v.baseRef !== 'string' ||
    typeof v.compareVersion !== 'string'
  ) {
    return null
  }
  return {
    commitOid: v.commitOid,
    parentOid: v.parentOid,
    compareRef: v.compareRef,
    baseRef: v.baseRef,
    compareVersion: v.compareVersion,
    ...(typeof v.subject === 'string' ? { subject: v.subject } : {}),
    ...(typeof v.message === 'string' ? { message: v.message } : {})
  }
}

const isConflictKind = (v: unknown): v is GitConflictKind =>
  v === 'both_modified' ||
  v === 'both_added' ||
  v === 'both_deleted' ||
  v === 'added_by_us' ||
  v === 'added_by_them' ||
  v === 'deleted_by_us' ||
  v === 'deleted_by_them'
const isConflictStatus = (v: unknown): v is GitConflictResolutionStatus =>
  v === 'unresolved' || v === 'resolved_locally'
const isConflictSource = (v: unknown): v is GitConflictStatusSource =>
  v === 'git' || v === 'session'

function parseConflictMetadata(v: unknown): OpenConflictMetadata | null {
  if (
    !isPlainObject(v) ||
    (v.kind !== 'conflict-editable' && v.kind !== 'conflict-placeholder') ||
    !isConflictKind(v.conflictKind) ||
    !isConflictStatus(v.conflictStatus) ||
    !isConflictSource(v.conflictStatusSource)
  ) {
    return null
  }
  return {
    kind: v.kind,
    conflictKind: v.conflictKind,
    conflictStatus: v.conflictStatus,
    conflictStatusSource: v.conflictStatusSource,
    ...(typeof v.message === 'string' ? { message: v.message } : {}),
    ...(typeof v.guidance === 'string' ? { guidance: v.guidance } : {})
  }
}

export function parseTransferableFile(rawFile: unknown): TransferableOpenFile | null {
  if (!isPlainObject(rawFile)) {
    return null
  }
  const { filePath, relativePath, worktreeId, language, mode } = rawFile
  if (
    !isNonEmptyStr(filePath) ||
    filePath.startsWith('html-preview::') ||
    typeof relativePath !== 'string' ||
    !isNonEmptyStr(worktreeId) ||
    typeof language !== 'string' ||
    language === 'simulator' ||
    (mode !== 'edit' && mode !== 'markdown-preview' && mode !== 'diff')
  ) {
    return null
  }
  if (rawFile.runtimeEnvironmentId !== undefined && !isNullableStr(rawFile.runtimeEnvironmentId)) {
    return null
  }
  const readOnly = rawFile.readOnly === true ? true : undefined
  const base: TransferableOpenFile = {
    filePath,
    relativePath,
    worktreeId,
    language,
    mode,
    ...(rawFile.runtimeEnvironmentId !== undefined
      ? { runtimeEnvironmentId: rawFile.runtimeEnvironmentId }
      : {}),
    ...(isNonEmptyStr(rawFile.externalSshTargetId)
      ? { externalSshTargetId: rawFile.externalSshTargetId }
      : {}),
    ...(isNonEmptyStr(rawFile.terminalArtifactGrantId)
      ? { terminalArtifactGrantId: rawFile.terminalArtifactGrantId }
      : {}),
    ...(isNonEmptyStr(rawFile.lspExternalDefinitionToken)
      ? { lspExternalDefinitionToken: rawFile.lspExternalDefinitionToken }
      : {}),
    ...(rawFile.isPreview === true ? { isPreview: true } : {}),
    ...(isExternalMutation(rawFile.externalMutation)
      ? { externalMutation: rawFile.externalMutation }
      : {}),
    ...(typeof rawFile.lastKnownDiskSignature === 'string'
      ? { lastKnownDiskSignature: rawFile.lastKnownDiskSignature }
      : {}),
    ...(readOnly ? { readOnly } : {}),
    ...(rawFile.csvPreviewOnly === true ? { csvPreviewOnly: true } : {}),
    ...(readOnly && rawFile.liveTail === true ? { liveTail: true } : {})
  }
  if (mode === 'edit') {
    const conflict =
      rawFile.conflict === undefined ? undefined : parseConflictMetadata(rawFile.conflict)
    if (rawFile.conflict !== undefined && !conflict) {
      return null
    }
    return {
      ...base,
      ...(rawFile.isUntitled === true ? { isUntitled: true } : {}),
      ...(typeof rawFile.deleteUntouchedOnClose === 'boolean'
        ? { deleteUntouchedOnClose: rawFile.deleteUntouchedOnClose }
        : {}),
      ...(conflict ? { conflict } : {})
    }
  }
  if (mode === 'markdown-preview') {
    return {
      ...base,
      ...(isNonEmptyStr(rawFile.markdownPreviewSourceFileId)
        ? { markdownPreviewSourceFileId: rawFile.markdownPreviewSourceFileId }
        : {}),
      ...(typeof rawFile.markdownPreviewAnchor === 'string'
        ? { markdownPreviewAnchor: rawFile.markdownPreviewAnchor }
        : {})
    }
  }
  if (!isSingleFileDiffSource(rawFile.diffSource)) {
    return null
  }
  const branchCompare =
    rawFile.diffSource === 'branch' ? parseBranchCompare(rawFile.branchCompare) : null
  if (rawFile.diffSource === 'branch' && !branchCompare) {
    return null
  }
  const commitCompare =
    rawFile.diffSource === 'commit' ? parseCommitCompare(rawFile.commitCompare) : null
  if (rawFile.diffSource === 'commit' && !commitCompare) {
    return null
  }
  return {
    ...base,
    diffSource: rawFile.diffSource,
    ...(branchCompare ? { branchCompare } : {}),
    ...(commitCompare ? { commitCompare } : {}),
    ...(typeof rawFile.branchOldPath === 'string' ? { branchOldPath: rawFile.branchOldPath } : {})
  }
}

export function parseMovedEditorTabViewState(raw: unknown): MovedEditorTabViewState | undefined {
  if (!isPlainObject(raw)) {
    return undefined
  }
  const viewState: MovedEditorTabViewState = {
    ...(isMarkdownViewMode(raw.markdownViewMode) ? { markdownViewMode: raw.markdownViewMode } : {}),
    ...(typeof raw.markdownRichModeSizeOverride === 'boolean'
      ? { markdownRichModeSizeOverride: raw.markdownRichModeSizeOverride }
      : {}),
    ...(isEditorViewMode(raw.editorViewMode) ? { editorViewMode: raw.editorViewMode } : {}),
    ...(typeof raw.editorCursorLine === 'number' && Number.isFinite(raw.editorCursorLine)
      ? { editorCursorLine: raw.editorCursorLine }
      : {}),
    ...(typeof raw.markdownFrontmatterVisible === 'boolean'
      ? { markdownFrontmatterVisible: raw.markdownFrontmatterVisible }
      : {}),
    ...(typeof raw.markdownTableOfContentsVisible === 'boolean'
      ? { markdownTableOfContentsVisible: raw.markdownTableOfContentsVisible }
      : {})
  }
  return Object.keys(viewState).length > 0 ? viewState : undefined
}

export function parseOptionalHostId(
  v: unknown
): { ok: true; value?: ExecutionHostId } | { ok: false } {
  if (v === undefined) {
    return { ok: true }
  }
  const parsed = typeof v === 'string' ? parseExecutionHostId(v) : null
  return parsed ? { ok: true, value: parsed.id } : { ok: false }
}

export function parseSyncMovedDraftPayload(raw: unknown): SyncMovedDraftPayload | null {
  if (!isPlainObject(raw) || !isNonEmptyStr(raw.fileId) || typeof raw.nextDraft !== 'string') {
    return null
  }
  let pinWorkspace: SyncMovedDraftPayload['pinWorkspace']
  if (isPlainObject(raw.pinWorkspace) && isNonEmptyStr(raw.pinWorkspace.placementWorkspaceId)) {
    const pinHost = parseOptionalHostId(raw.pinWorkspace.placementExecutionHostId)
    if (!pinHost.ok) {
      return null
    }
    pinWorkspace = {
      placementWorkspaceId: raw.pinWorkspace.placementWorkspaceId,
      ...(pinHost.value !== undefined ? { placementExecutionHostId: pinHost.value } : {})
    }
  }
  return {
    fileId: raw.fileId,
    nextDraft: raw.nextDraft,
    ...(typeof raw.expectedDraft === 'string' ? { expectedDraft: raw.expectedDraft } : {}),
    ...(typeof raw.lastKnownDiskSignature === 'string'
      ? { lastKnownDiskSignature: raw.lastKnownDiskSignature }
      : {}),
    ...(isExternalMutation(raw.externalMutation) ? { externalMutation: raw.externalMutation } : {}),
    ...(pinWorkspace ? { pinWorkspace } : {})
  }
}
