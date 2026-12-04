import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import {
  diskBaselineSignatureLength,
  getDiskBaselineSignature
} from '../../../../shared/file-write/disk-baseline-signature'
import type {
  LspApplyWorkspaceEditParams,
  LspDocumentChange,
  LspWorkspaceEditPrecondition
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  validateWorkspaceTargetPath,
  type WorkspaceBoundaryContext
} from './workspace-edit-path-guard'

export function isErrnoCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

export function isLosslessUtf8Buffer(rawBytes: Buffer): boolean {
  return isUtf8(rawBytes) && !rawBytes.includes(0)
}

/**
 * Per LSP 3.17 WorkspaceEdit specification, when `documentChanges` is present,
 * legacy `changes` MUST be ignored so servers emitting both never double-apply edits.
 */
export function collectOrderedOperations(
  edit: LspApplyWorkspaceEditParams['edit']
): LspDocumentChange[] {
  if (edit.documentChanges !== undefined) {
    return [...edit.documentChanges]
  }
  if (!edit.changes) {
    return []
  }
  return Object.entries(edit.changes).map(([uri, edits]) => ({
    textDocument: { uri, version: null },
    edits
  }))
}

export async function verifyWorkspaceEditDiskPrecondition(
  precondition: LspWorkspaceEditPrecondition,
  boundary: WorkspaceBoundaryContext
): Promise<string | null> {
  const checked = await validateWorkspaceTargetPath(precondition.filePath, boundary)
  if (!checked.ok) {
    return checked.reason
  }
  const { fsPath, logicalPath } = checked.target
  const expectsMissing =
    precondition.expectedSha256 === null ||
    (precondition.expectedSha256 === undefined && precondition.expectedMtimeMs === null)

  let fileStat: Awaited<ReturnType<typeof stat>> | null = null
  try {
    fileStat = await stat(fsPath)
  } catch (error) {
    if (!isErrnoCode(error, 'ENOENT')) {
      return `Unable to verify disk precondition for ${logicalPath}`
    }
  }

  if (expectsMissing) {
    return fileStat ? `Disk precondition failed: file unexpectedly exists at ${logicalPath}` : null
  }
  if (!fileStat) {
    return `Disk precondition failed: expected file is missing at ${logicalPath}`
  }
  if (fileStat.isDirectory()) {
    return `Disk precondition failed: expected regular file but found directory at ${logicalPath}`
  }
  if (
    typeof precondition.expectedMtimeMs === 'number' &&
    Math.abs(fileStat.mtimeMs - precondition.expectedMtimeMs) > 0.01
  ) {
    return `Disk precondition failed: file modified on disk (mtime mismatch) at ${logicalPath}`
  }
  if (typeof precondition.expectedSha256 === 'string') {
    const rawBytes = await readFile(fsPath)
    if (diskBaselineSignatureLength(precondition.expectedSha256) !== null) {
      if (!isLosslessUtf8Buffer(rawBytes)) {
        return `Disk precondition failed: file is not lossless UTF-8 text at ${logicalPath}`
      }
      const actualSignature = getDiskBaselineSignature(rawBytes.toString('utf8'))
      if (actualSignature !== precondition.expectedSha256) {
        return `Disk precondition failed: baseline signature mismatch at ${logicalPath}`
      }
    } else {
      const actualHash = createHash('sha256').update(rawBytes).digest('hex')
      if (actualHash !== precondition.expectedSha256.trim().toLowerCase()) {
        return `Disk precondition failed: SHA-256 mismatch at ${logicalPath}`
      }
    }
  }
  return null
}
