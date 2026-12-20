// Durable disk export, verification, and write-fencing of 0.6.0 auxiliary and purged-workspace dirty drafts.

import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { parseExecutionHostId } from '../../../../shared/execution-host/execution-host'
import type { StoreRuntimeState } from '../store-runtime-state'
import {
  RECOVERED_AUXILIARY_DRAFTS_DIR,
  RECOVERED_AUXILIARY_DRAFTS_STATUS_FILE,
  auxiliaryDraftRecoveryStatusPath,
  buildAuxiliaryDraftRecoveryPair,
  buildAuxiliaryDraftRecoveryPath,
  buildAuxiliaryDraftRecoveryRecord,
  sha256Utf8,
  type LegacyAuxiliaryDraftRecoveryExport,
  type LegacyAuxiliaryDraftRecoveryReason,
  type LegacyAuxiliaryDraftRecoveryStatusRecord
} from './legacy-auxiliary-draft-recovery-paths'

export {
  RECOVERED_AUXILIARY_DRAFTS_DIR,
  RECOVERED_AUXILIARY_DRAFTS_STATUS_FILE,
  auxiliaryDraftRecoveryStatusPath,
  buildAuxiliaryDraftRecoveryPair,
  buildAuxiliaryDraftRecoveryPath,
  buildAuxiliaryDraftRecoveryRecord,
  type LegacyAuxiliaryDraftRecoveryExport,
  type LegacyAuxiliaryDraftRecoveryReason,
  type LegacyAuxiliaryDraftRecoveryStatusRecord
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

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const VALID_RECOVERY_REASONS = new Set<string>([
  'imported-dirty-draft',
  'repaired-primary-draft',
  'conflicting-draft',
  'unplaceable-workspace',
  'missing-path-draft',
  'owner-collision',
  'purged-workspace-draft'
])

function isValidRecoveryReason(value: unknown): value is LegacyAuxiliaryDraftRecoveryReason {
  return typeof value === 'string' && VALID_RECOVERY_REASONS.has(value)
}

async function readPriorRecoveryStatusEntries(
  statusPath: string
): Promise<Map<string, Omit<LegacyAuxiliaryDraftRecoveryExport, 'content'>>> {
  const entries = new Map<string, Omit<LegacyAuxiliaryDraftRecoveryExport, 'content'>>()
  const raw = await fs.readFile(statusPath, 'utf8').catch(() => null)
  if (!raw) {
    return entries
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainRecord(parsed) || !Array.isArray(parsed.entries)) {
      return entries
    }
    for (const item of parsed.entries) {
      if (!isPlainRecord(item)) {
        continue
      }
      const parsedHost =
        typeof item.originalHostId === 'string' ? parseExecutionHostId(item.originalHostId) : null
      if (
        typeof item.recoveryFilePath === 'string' &&
        typeof item.contentSha256 === 'string' &&
        typeof item.slotKey === 'string' &&
        isValidRecoveryReason(item.reason) &&
        parsedHost &&
        typeof item.originalWorktreeId === 'string' &&
        typeof item.originalFilePath === 'string' &&
        typeof item.originalRelativePath === 'string'
      ) {
        entries.set(item.recoveryFilePath, {
          recoveryFilePath: item.recoveryFilePath,
          contentSha256: item.contentSha256,
          slotKey: item.slotKey,
          reason: item.reason,
          originalHostId: parsedHost.id,
          originalWorktreeId: item.originalWorktreeId,
          originalFilePath: item.originalFilePath,
          originalRelativePath: item.originalRelativePath,
          ...(typeof item.runtimeEnvironmentId === 'string' || item.runtimeEnvironmentId === null
            ? { runtimeEnvironmentId: item.runtimeEnvironmentId }
            : {}),
          ...(typeof item.externalSshTargetId === 'string'
            ? { externalSshTargetId: item.externalSshTargetId }
            : {}),
          ...(item.mirroredFromRuntimeSession === true
            ? { mirroredFromRuntimeSession: true as const }
            : {}),
          ...(typeof item.lastKnownDiskSignature === 'string'
            ? { lastKnownDiskSignature: item.lastKnownDiskSignature }
            : {})
        })
      }
    }
  } catch {
    // Corrupted prior status file is replaced atomically with verified entries from this pass.
  }
  return entries
}

export async function writeLegacyAuxiliaryDraftRecoveryExports(
  exportsList: readonly LegacyAuxiliaryDraftRecoveryExport[],
  dataFile?: string
): Promise<void> {
  const statusTarget =
    dataFile !== undefined
      ? auxiliaryDraftRecoveryStatusPath(dataFile)
      : exportsList[0]
        ? join(dirname(exportsList[0].recoveryFilePath), RECOVERED_AUXILIARY_DRAFTS_STATUS_FILE)
        : null
  const mergedEntries = statusTarget
    ? await readPriorRecoveryStatusEntries(statusTarget)
    : new Map<string, Omit<LegacyAuxiliaryDraftRecoveryExport, 'content'>>()

  for (const item of exportsList) {
    const expectedSha = item.contentSha256 || sha256Utf8(item.content)
    await writeAtomicUtf8(item.recoveryFilePath, item.content)
    const verifiedContent = await fs.readFile(item.recoveryFilePath, 'utf8')
    if (sha256Utf8(verifiedContent) !== expectedSha) {
      throw new Error(`Recovered auxiliary draft verification mismatch at ${item.recoveryFilePath}`)
    }
    const { content: _content, ...metadata } = item
    const fullMeta = { ...metadata, contentSha256: expectedSha }
    await writeAtomicUtf8(`${item.recoveryFilePath}.meta.json`, JSON.stringify(fullMeta, null, 2))
    mergedEntries.set(item.recoveryFilePath, fullMeta)
  }

  if (statusTarget && mergedEntries.size > 0) {
    const statusRecord: LegacyAuxiliaryDraftRecoveryStatusRecord = {
      version: 1,
      status: 'completed',
      updatedAt: new Date().toISOString(),
      dataFile: dataFile ?? dirname(dirname(statusTarget)),
      count: mergedEntries.size,
      entries: [...mergedEntries.values()]
    }
    await writeAtomicUtf8(statusTarget, JSON.stringify(statusRecord, null, 2))
  }
}

export function adoptPendingAuxiliaryDraftExports(
  runtime: Pick<StoreRuntimeState, 'pendingAuxiliaryDraftExports'>,
  inherited?: readonly LegacyAuxiliaryDraftRecoveryExport[]
): void {
  if (!inherited || inherited.length === 0) {
    return
  }
  const seen = new Set(runtime.pendingAuxiliaryDraftExports.map((item) => item.recoveryFilePath))
  for (const item of inherited) {
    if (!seen.has(item.recoveryFilePath)) {
      seen.add(item.recoveryFilePath)
      runtime.pendingAuxiliaryDraftExports.push(item)
    }
  }
}

export type AuxiliaryDraftExportRuntime = Pick<
  StoreRuntimeState,
  | 'dataFile'
  | 'pendingAuxiliaryDraftExports'
  | 'exportedAuxiliaryRecoveryPaths'
  | 'pendingSnapshotFileWork'
  | 'writesFrozen'
  | 'writesFrozenByAuxiliaryExport'
  | 'auxiliaryDraftExportState'
  | 'auxiliaryDraftExportError'
  | 'fatalMutationError'
  | 'quitFlushStarted'
  | 'profileMaintenancePending'
>

/** Flush pending recovery draft exports while fencing profile writes until every draft is verified on disk. */
export function enqueueLegacyAuxiliaryDraftRecoveryExports(
  runtime: AuxiliaryDraftExportRuntime,
  onVerified?: () => void
): boolean {
  if (runtime.pendingAuxiliaryDraftExports.length === 0) {
    return false
  }
  const batch = runtime.pendingAuxiliaryDraftExports
    .splice(0)
    .filter((item) => !runtime.exportedAuxiliaryRecoveryPaths.has(item.recoveryFilePath))
  if (batch.length === 0) {
    return false
  }
  runtime.auxiliaryDraftExportState = 'pending'
  runtime.auxiliaryDraftExportError = null
  if (!runtime.writesFrozen) {
    runtime.writesFrozen = true
    runtime.writesFrozenByAuxiliaryExport = true
  }
  const previous = runtime.pendingSnapshotFileWork ?? Promise.resolve()
  const work = previous
    .then(async () => {
      if (runtime.auxiliaryDraftExportState === 'failed' || runtime.fatalMutationError !== null) {
        return
      }
      await writeLegacyAuxiliaryDraftRecoveryExports(batch, runtime.dataFile)
      for (const item of batch) {
        runtime.exportedAuxiliaryRecoveryPaths.add(item.recoveryFilePath)
      }
      if (
        runtime.pendingAuxiliaryDraftExports.length === 0 &&
        runtime.fatalMutationError === null &&
        runtime.pendingSnapshotFileWork === work
      ) {
        runtime.auxiliaryDraftExportState = 'verified'
        if (
          runtime.writesFrozenByAuxiliaryExport &&
          !runtime.quitFlushStarted &&
          !runtime.profileMaintenancePending
        ) {
          runtime.writesFrozen = false
          runtime.writesFrozenByAuxiliaryExport = false
          onVerified?.()
        }
      }
    })
    .catch(async (error: unknown) => {
      const normalizedError = error instanceof Error ? error : new Error(String(error))
      console.error(
        '[persistence] Failed to export recovered 0.6.0 auxiliary drafts; keeping profile writes frozen:',
        normalizedError
      )
      runtime.writesFrozen = true
      runtime.writesFrozenByAuxiliaryExport = false
      runtime.auxiliaryDraftExportState = 'failed'
      runtime.auxiliaryDraftExportError = normalizedError
      runtime.fatalMutationError ??= normalizedError
      const statusTarget = auxiliaryDraftRecoveryStatusPath(runtime.dataFile)
      const failedRecord: LegacyAuxiliaryDraftRecoveryStatusRecord = {
        version: 1,
        status: 'failed',
        updatedAt: new Date().toISOString(),
        dataFile: runtime.dataFile,
        count: batch.length,
        error: normalizedError.message,
        entries: batch.map(({ content: _content, ...meta }) => meta)
      }
      await writeAtomicUtf8(statusTarget, JSON.stringify(failedRecord, null, 2)).catch(
        () => undefined
      )
    })
    .finally(() => {
      if (runtime.pendingSnapshotFileWork === work) {
        runtime.pendingSnapshotFileWork = null
      }
    })
  runtime.pendingSnapshotFileWork = work
  return true
}
