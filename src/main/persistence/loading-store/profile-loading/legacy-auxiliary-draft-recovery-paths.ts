// Path derivation and recovery open-file pair construction for 0.6.0 auxiliary/purged drafts.

import { createHash } from 'node:crypto'
import { basename, dirname, extname, join } from 'node:path'
import {
  LOCAL_EXECUTION_HOST_ID,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import type { PersistedOpenFile } from '../../../../shared/workspace-session/workspace-session-state-types'

export const RECOVERED_AUXILIARY_DRAFTS_DIR = 'recovered-auxiliary-drafts'
export const RECOVERED_AUXILIARY_DRAFTS_STATUS_FILE = 'recovery-status.json'

export type LegacyAuxiliaryDraftRecoveryReason =
  | 'imported-dirty-draft'
  | 'repaired-primary-draft'
  | 'conflicting-draft'
  | 'unplaceable-workspace'
  | 'missing-path-draft'
  | 'owner-collision'
  | 'purged-workspace-draft'

export type LegacyAuxiliaryDraftRecoveryExport = {
  readonly recoveryFilePath: string
  readonly content: string
  readonly contentSha256: string
  readonly slotKey: string
  readonly reason: LegacyAuxiliaryDraftRecoveryReason
  readonly originalHostId: ExecutionHostId
  readonly originalWorktreeId: string
  readonly originalFilePath: string
  readonly originalRelativePath: string
  readonly runtimeEnvironmentId?: string | null
  readonly externalSshTargetId?: string
  readonly mirroredFromRuntimeSession?: true
  readonly lastKnownDiskSignature?: string
}

export type LegacyAuxiliaryDraftRecoveryStatusRecord = {
  readonly version: 1
  readonly status: 'completed' | 'failed'
  readonly updatedAt: string
  readonly dataFile: string
  readonly count: number
  readonly error?: string
  readonly entries: readonly Omit<LegacyAuxiliaryDraftRecoveryExport, 'content'>[]
}

export const sha256Utf8 = (value: string): string =>
  createHash('sha256').update(value, 'utf8').digest('hex')

function sanitizeFilenameSegment(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+|[._]+$/g, '')
  return cleaned.slice(0, 48) || fallback
}

export function auxiliaryDraftRecoveryStatusPath(dataFile: string): string {
  return join(
    dirname(dataFile),
    RECOVERED_AUXILIARY_DRAFTS_DIR,
    RECOVERED_AUXILIARY_DRAFTS_STATUS_FILE
  )
}

export function buildAuxiliaryDraftRecoveryPath(input: {
  dataFile: string
  slotKey: string
  originalHostId: ExecutionHostId
  originalWorktreeId: string
  originalFilePath: string
  originalRelativePath?: string
  runtimeEnvironmentId?: string | null
  externalSshTargetId?: string
  mirroredFromRuntimeSession?: boolean
  content: string
}): string {
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        input.slotKey,
        input.originalHostId,
        input.originalWorktreeId,
        input.originalFilePath,
        input.runtimeEnvironmentId?.trim() || '',
        input.externalSshTargetId?.trim() || '',
        input.mirroredFromRuntimeSession === true,
        input.content
      ])
    )
    .digest('hex')
    .slice(0, 12)
  const safeSlot = sanitizeFilenameSegment(input.slotKey, 'slot')
  const nameSource = input.originalFilePath.trim() || input.originalRelativePath?.trim() || ''
  const normalizedBase = basename(nameSource.replaceAll('\\', '/')) || 'untitled-draft.txt'
  const ext = extname(normalizedBase)
  const stem = sanitizeFilenameSegment(
    ext ? normalizedBase.slice(0, -ext.length) : normalizedBase,
    'untitled-draft'
  )
  const safeExt = ext && /^[.][A-Za-z0-9_-]{1,16}$/.test(ext) ? ext : ''
  return join(
    dirname(input.dataFile),
    RECOVERED_AUXILIARY_DRAFTS_DIR,
    `${safeSlot}-${digest}-${stem}${safeExt}`
  )
}

export function buildAuxiliaryDraftRecoveryRecord(params: {
  dataFile: string
  auxFile: Pick<
    PersistedOpenFile,
    | 'filePath'
    | 'relativePath'
    | 'dirtyDraftContent'
    | 'runtimeEnvironmentId'
    | 'externalSshTargetId'
    | 'mirroredFromRuntimeSession'
    | 'lastKnownDiskSignature'
  >
  slotKey: string
  reason: LegacyAuxiliaryDraftRecoveryReason
  originalHostId: ExecutionHostId
  originalWorktreeId: string
}): LegacyAuxiliaryDraftRecoveryExport | null {
  const content = params.auxFile.dirtyDraftContent
  if (content === undefined) {
    return null
  }
  const recoveryFilePath = buildAuxiliaryDraftRecoveryPath({
    dataFile: params.dataFile,
    slotKey: params.slotKey,
    originalHostId: params.originalHostId,
    originalWorktreeId: params.originalWorktreeId,
    originalFilePath: params.auxFile.filePath,
    originalRelativePath: params.auxFile.relativePath,
    runtimeEnvironmentId: params.auxFile.runtimeEnvironmentId,
    externalSshTargetId: params.auxFile.externalSshTargetId,
    mirroredFromRuntimeSession: params.auxFile.mirroredFromRuntimeSession,
    content
  })
  return {
    recoveryFilePath,
    content,
    contentSha256: sha256Utf8(content),
    slotKey: params.slotKey,
    reason: params.reason,
    originalHostId: params.originalHostId,
    originalWorktreeId: params.originalWorktreeId,
    originalFilePath: params.auxFile.filePath,
    originalRelativePath: params.auxFile.relativePath,
    ...(params.auxFile.runtimeEnvironmentId !== undefined
      ? { runtimeEnvironmentId: params.auxFile.runtimeEnvironmentId }
      : {}),
    ...(params.auxFile.externalSshTargetId !== undefined
      ? { externalSshTargetId: params.auxFile.externalSshTargetId }
      : {}),
    ...(params.auxFile.mirroredFromRuntimeSession === true
      ? { mirroredFromRuntimeSession: true as const }
      : {}),
    ...(params.auxFile.lastKnownDiskSignature !== undefined
      ? { lastKnownDiskSignature: params.auxFile.lastKnownDiskSignature }
      : {})
  }
}

export function buildAuxiliaryDraftRecoveryPair(params: {
  dataFile: string
  auxFile: PersistedOpenFile
  slotKey: string
  reason: LegacyAuxiliaryDraftRecoveryReason
  originalHostId: ExecutionHostId
  originalWorktreeId: string
  placementWorkspaceKey: string
}): { exportRecord: LegacyAuxiliaryDraftRecoveryExport; openFile: PersistedOpenFile } | null {
  const exportRecord = buildAuxiliaryDraftRecoveryRecord(params)
  if (!exportRecord) {
    return null
  }
  const qualifiers: string[] = []
  if (params.originalHostId !== LOCAL_EXECUTION_HOST_ID) {
    qualifiers.push(params.originalHostId)
  }
  if (params.auxFile.externalSshTargetId) {
    qualifiers.push(`ssh:${params.auxFile.externalSshTargetId}`)
  }
  const qualifierPrefix = qualifiers.length > 0 ? `${qualifiers.join(', ')}, ` : ''
  const baseRel =
    params.auxFile.relativePath.trim() ||
    basename(params.auxFile.filePath.replaceAll('\\', '/')) ||
    basename(exportRecord.recoveryFilePath)
  const openFile: PersistedOpenFile = {
    filePath: exportRecord.recoveryFilePath,
    relativePath: `${baseRel} (${qualifierPrefix}recovered from ${params.slotKey})`,
    worktreeId: params.placementWorkspaceKey,
    language: params.auxFile.language,
    dirtyDraftContent: exportRecord.content,
    ...(params.auxFile.lastKnownDiskSignature !== undefined
      ? { lastKnownDiskSignature: params.auxFile.lastKnownDiskSignature }
      : {}),
    isUntitled: true,
    deleteUntouchedOnClose: false
  }
  return { exportRecord, openFile }
}
