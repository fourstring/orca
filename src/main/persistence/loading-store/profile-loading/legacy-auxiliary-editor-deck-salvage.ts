// Open-file salvage, missing-path draft synthesis, and primary+auxiliary merge validation for 0.6.0 decks.

import { basename } from 'node:path'
import { FLOATING_TERMINAL_WORKTREE_ID } from '../../../../shared/workspace/identity/floating-workspace-id'
import { persistedOpenFileSchema } from '../../../../shared/workspace-session/workspace-session-editor-schema'
import type { PersistedOpenFile } from '../../../../shared/workspace-session/workspace-session-state-types'

export const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function sanitizeReadOnlyDraft(file: PersistedOpenFile): PersistedOpenFile {
  if (file.readOnly !== true) {
    return file
  }
  const { dirtyDraftContent: _d, lastKnownDiskSignature: _s, ...rest } = file
  return rest
}

export function salvageMissingPathDirtyAuxiliaryFile(
  rawFile: unknown,
  fallbackWorktreeId: string
): PersistedOpenFile | null {
  if (
    !isPlainRecord(rawFile) ||
    rawFile.readOnly === true ||
    typeof rawFile.dirtyDraftContent !== 'string'
  ) {
    return null
  }
  if (typeof rawFile.filePath === 'string' && rawFile.filePath.trim().length > 0) {
    return null
  }
  const externalSshTargetId =
    typeof rawFile.externalSshTargetId === 'string' && rawFile.externalSshTargetId.trim().length > 0
      ? rawFile.externalSshTargetId.trim()
      : undefined
  const salvaged = persistedOpenFileSchema.safeParse({
    filePath: '',
    relativePath:
      typeof rawFile.relativePath === 'string' && rawFile.relativePath.trim().length > 0
        ? rawFile.relativePath.trim()
        : 'untitled-draft.txt',
    worktreeId:
      typeof rawFile.worktreeId === 'string' && rawFile.worktreeId.length > 0
        ? rawFile.worktreeId
        : fallbackWorktreeId || FLOATING_TERMINAL_WORKTREE_ID,
    language:
      typeof rawFile.language === 'string' && rawFile.language.length > 0
        ? rawFile.language
        : 'plaintext',
    ...(typeof rawFile.runtimeEnvironmentId === 'string' || rawFile.runtimeEnvironmentId === null
      ? { runtimeEnvironmentId: rawFile.runtimeEnvironmentId }
      : {}),
    ...(rawFile.mirroredFromRuntimeSession === true ? { mirroredFromRuntimeSession: true } : {}),
    ...(externalSshTargetId ? { externalSshTargetId } : {}),
    dirtyDraftContent: rawFile.dirtyDraftContent,
    ...(typeof rawFile.lastKnownDiskSignature === 'string'
      ? { lastKnownDiskSignature: rawFile.lastKnownDiskSignature }
      : {}),
    isUntitled: true,
    deleteUntouchedOnClose: false
  })
  return salvaged.success ? salvaged.data : null
}

/** Validates a merged primary+auxiliary record and repairs invalid primary fields (e.g. `language: null`). */
export function mergeAndValidatePrimaryOpenFile(
  primary: Record<string, unknown>,
  auxFile: PersistedOpenFile,
  targetWorkspaceKey: string
): { file: PersistedOpenFile; repaired: boolean } {
  const { isPreview: _preview, ...restPrimary } = primary
  const directCandidate = {
    ...restPrimary,
    worktreeId: targetWorkspaceKey,
    dirtyDraftContent: auxFile.dirtyDraftContent,
    ...(auxFile.lastKnownDiskSignature !== undefined &&
    typeof restPrimary.lastKnownDiskSignature !== 'string'
      ? { lastKnownDiskSignature: auxFile.lastKnownDiskSignature }
      : {})
  }
  const directParsed = persistedOpenFileSchema.safeParse(directCandidate)
  if (directParsed.success) {
    return { file: sanitizeReadOnlyDraft(directParsed.data), repaired: false }
  }
  const repairedCandidate = {
    ...auxFile,
    worktreeId: targetWorkspaceKey,
    ...(typeof restPrimary.relativePath === 'string' && restPrimary.relativePath.length > 0
      ? { relativePath: restPrimary.relativePath }
      : {}),
    ...(typeof restPrimary.language === 'string' && restPrimary.language.length > 0
      ? { language: restPrimary.language }
      : {}),
    ...(typeof restPrimary.lastKnownDiskSignature === 'string'
      ? { lastKnownDiskSignature: restPrimary.lastKnownDiskSignature }
      : auxFile.lastKnownDiskSignature !== undefined
        ? { lastKnownDiskSignature: auxFile.lastKnownDiskSignature }
        : {}),
    ...(restPrimary.isUntitled === true ? { isUntitled: true } : {}),
    ...(typeof restPrimary.deleteUntouchedOnClose === 'boolean'
      ? { deleteUntouchedOnClose: restPrimary.deleteUntouchedOnClose }
      : {})
  }
  const repairedParsed = persistedOpenFileSchema.safeParse(repairedCandidate)
  return {
    file: repairedParsed.success ? sanitizeReadOnlyDraft(repairedParsed.data) : auxFile,
    repaired: true
  }
}

export function salvageAuxiliaryOpenFile(
  rawFile: unknown,
  fallbackWorktreeId: string
): PersistedOpenFile | null {
  const direct = persistedOpenFileSchema.safeParse(rawFile)
  if (direct.success) {
    if (!direct.data.filePath.trim()) {
      return null
    }
    return sanitizeReadOnlyDraft(direct.data)
  }
  if (
    !isPlainRecord(rawFile) ||
    typeof rawFile.filePath !== 'string' ||
    !rawFile.filePath.trim() ||
    typeof rawFile.dirtyDraftContent !== 'string'
  ) {
    return null
  }
  const externalSshTargetId =
    typeof rawFile.externalSshTargetId === 'string' && rawFile.externalSshTargetId.trim().length > 0
      ? rawFile.externalSshTargetId.trim()
      : undefined
  const salvaged = persistedOpenFileSchema.safeParse({
    filePath: rawFile.filePath,
    relativePath:
      typeof rawFile.relativePath === 'string' && rawFile.relativePath.length > 0
        ? rawFile.relativePath
        : basename(rawFile.filePath.replaceAll('\\', '/')) || rawFile.filePath,
    worktreeId:
      typeof rawFile.worktreeId === 'string' && rawFile.worktreeId.length > 0
        ? rawFile.worktreeId
        : fallbackWorktreeId,
    language:
      typeof rawFile.language === 'string' && rawFile.language.length > 0
        ? rawFile.language
        : 'plaintext',
    ...(rawFile.isPreview === true ? { isPreview: true } : {}),
    ...(typeof rawFile.runtimeEnvironmentId === 'string' || rawFile.runtimeEnvironmentId === null
      ? { runtimeEnvironmentId: rawFile.runtimeEnvironmentId }
      : {}),
    ...(rawFile.mirroredFromRuntimeSession === true ? { mirroredFromRuntimeSession: true } : {}),
    ...(externalSshTargetId ? { externalSshTargetId } : {}),
    dirtyDraftContent: rawFile.dirtyDraftContent,
    ...(typeof rawFile.lastKnownDiskSignature === 'string'
      ? { lastKnownDiskSignature: rawFile.lastKnownDiskSignature }
      : {}),
    ...(rawFile.isUntitled === true ? { isUntitled: true } : {}),
    ...(typeof rawFile.deleteUntouchedOnClose === 'boolean'
      ? { deleteUntouchedOnClose: rawFile.deleteUntouchedOnClose }
      : {})
  })
  return salvaged.success ? sanitizeReadOnlyDraft(salvaged.data) : null
}
