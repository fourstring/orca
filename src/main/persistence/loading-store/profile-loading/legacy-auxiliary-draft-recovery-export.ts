// Durable disk export of conflicting or unplaceable 0.6.0 auxiliary editor drafts.

import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import {
  LOCAL_EXECUTION_HOST_ID,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import type { PersistedOpenFile } from '../../../../shared/workspace-session/workspace-session-state-types'
import type { StoreRuntimeState } from '../store-runtime-state'

export const RECOVERED_AUXILIARY_DRAFTS_DIR = 'recovered-auxiliary-drafts'

export type LegacyAuxiliaryDraftRecoveryExport = {
  readonly recoveryFilePath: string
  readonly content: string
  readonly slotKey: string
  readonly reason: 'conflicting-draft' | 'unplaceable-workspace'
  readonly originalHostId: ExecutionHostId
  readonly originalWorktreeId: string
  readonly originalFilePath: string
  readonly originalRelativePath: string
  readonly runtimeEnvironmentId?: string | null
  readonly externalSshTargetId?: string
  readonly lastKnownDiskSignature?: string
}

function sanitizeFilenameSegment(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+|[._]+$/g, '')
  return cleaned.slice(0, 48) || fallback
}

export function buildAuxiliaryDraftRecoveryPath(input: {
  dataFile: string
  slotKey: string
  originalHostId: ExecutionHostId
  originalWorktreeId: string
  originalFilePath: string
  content: string
}): string {
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        input.slotKey,
        input.originalHostId,
        input.originalWorktreeId,
        input.originalFilePath,
        input.content
      ])
    )
    .digest('hex')
    .slice(0, 12)
  const safeSlot = sanitizeFilenameSegment(input.slotKey, 'slot')
  const normalizedBase = basename(input.originalFilePath.replaceAll('\\', '/')) || 'draft.txt'
  const ext = extname(normalizedBase)
  const stem = sanitizeFilenameSegment(
    ext ? normalizedBase.slice(0, -ext.length) : normalizedBase,
    'draft'
  )
  const safeExt = ext && /^[.][A-Za-z0-9_-]{1,16}$/.test(ext) ? ext : ''
  return join(
    dirname(input.dataFile),
    RECOVERED_AUXILIARY_DRAFTS_DIR,
    `${safeSlot}-${digest}-${stem}${safeExt}`
  )
}

export function buildAuxiliaryDraftRecoveryPair(params: {
  dataFile: string
  auxFile: PersistedOpenFile
  slotKey: string
  reason: 'conflicting-draft' | 'unplaceable-workspace'
  originalHostId: ExecutionHostId
  originalWorktreeId: string
  placementWorkspaceKey: string
}): { exportRecord: LegacyAuxiliaryDraftRecoveryExport; openFile: PersistedOpenFile } | null {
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
    content
  })
  const exportRecord: LegacyAuxiliaryDraftRecoveryExport = {
    recoveryFilePath,
    content,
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
    ...(params.auxFile.lastKnownDiskSignature !== undefined
      ? { lastKnownDiskSignature: params.auxFile.lastKnownDiskSignature }
      : {})
  }
  const hostSuffix =
    params.originalHostId !== LOCAL_EXECUTION_HOST_ID ? `${params.originalHostId}, ` : ''
  const baseRel =
    params.auxFile.relativePath ||
    basename(params.auxFile.filePath.replaceAll('\\', '/')) ||
    'draft'
  const openFile: PersistedOpenFile = {
    filePath: recoveryFilePath,
    relativePath: `${baseRel} (${hostSuffix}recovered from ${params.slotKey})`,
    worktreeId: params.placementWorkspaceKey,
    language: params.auxFile.language,
    dirtyDraftContent: content,
    ...(params.auxFile.lastKnownDiskSignature !== undefined
      ? { lastKnownDiskSignature: params.auxFile.lastKnownDiskSignature }
      : {}),
    isUntitled: true,
    deleteUntouchedOnClose: false
  }
  return { exportRecord, openFile }
}

async function writeAtomicUtf8(targetPath: string, content: string): Promise<void> {
  await fs.mkdir(dirname(targetPath), { recursive: true, mode: 0o700 })
  const tmpPath = `${targetPath}.${process.pid}-${randomUUID()}.tmp`
  try {
    await fs.writeFile(tmpPath, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    await fs.rename(tmpPath, targetPath)
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined)
    throw error
  }
}

export async function writeLegacyAuxiliaryDraftRecoveryExports(
  exportsList: readonly LegacyAuxiliaryDraftRecoveryExport[]
): Promise<void> {
  for (const item of exportsList) {
    await writeAtomicUtf8(item.recoveryFilePath, item.content)
    const { content: _content, ...metadata } = item
    await writeAtomicUtf8(`${item.recoveryFilePath}.meta.json`, JSON.stringify(metadata, null, 2))
  }
}

/** Flush pending recovery draft exports before any async profile save can replace the raw 0.6.0 state. */
export function enqueueLegacyAuxiliaryDraftRecoveryExports(
  runtime: Pick<
    StoreRuntimeState,
    | 'pendingAuxiliaryDraftExports'
    | 'pendingSnapshotFileWork'
    | 'writesFrozen'
    | 'fatalMutationError'
  >
): void {
  if (runtime.pendingAuxiliaryDraftExports.length === 0) {
    return
  }
  const batch = runtime.pendingAuxiliaryDraftExports.splice(0)
  const previous = runtime.pendingSnapshotFileWork ?? Promise.resolve()
  const work = previous
    .then(() => writeLegacyAuxiliaryDraftRecoveryExports(batch))
    .catch((error: unknown) => {
      console.error(
        '[persistence] Failed to export recovered 0.6.0 auxiliary drafts; freezing profile writes:',
        error
      )
      runtime.writesFrozen = true
      runtime.fatalMutationError ??= error instanceof Error ? error : new Error(String(error))
    })
    .finally(() => {
      if (runtime.pendingSnapshotFileWork === work) {
        runtime.pendingSnapshotFileWork = null
      }
    })
  runtime.pendingSnapshotFileWork = work
}
