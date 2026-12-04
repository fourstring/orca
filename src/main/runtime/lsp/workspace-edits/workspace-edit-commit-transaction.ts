import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { LspApplyWorkspaceEditResult } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  comparablePathKey,
  isWindowsStylePath,
  normalizeHostFilesystemPath
} from '../descriptor-registry/lsp-project-root-resolver'
import {
  hasForbiddenGitMetadataSegment,
  isInsideOrEqualKey,
  stripExtendedWindowsPrefix,
  type WorkspaceBoundaryContext
} from './workspace-edit-path-guard'
import type { StagedDiskStep } from './workspace-edit-plan-builder'

export type WorkspaceEditCommitFs = {
  lstat: typeof lstat
  stat: typeof stat
  realpath: typeof realpath
  mkdir: typeof mkdir
  writeFile: typeof writeFile
  chmod: typeof chmod
  rename: (fromPath: string, toPath: string) => Promise<void>
  rm: typeof rm
  rmdir: typeof rmdir
}

type BackupRecord = {
  readonly backupPath: string
  readonly originalPath: string
  restored: boolean
}

const DEFAULT_RENAME_ATTEMPTS = 6
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

async function renameWithTransientRetry(source: string, target: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(source, target)
      return
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined
      if (
        process.platform !== 'win32' ||
        attempt >= DEFAULT_RENAME_ATTEMPTS ||
        (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')
      ) {
        throw error
      }
      await delay(attempt * 40)
    }
  }
}

export const defaultWorkspaceEditCommitFs: WorkspaceEditCommitFs = {
  lstat,
  stat,
  realpath,
  mkdir,
  writeFile,
  chmod,
  rename: renameWithTransientRetry,
  rm,
  rmdir
}
async function pathExists(fsImpl: WorkspaceEditCommitFs, targetPath: string): Promise<boolean> {
  return fsImpl.lstat(targetPath).then(
    () => true,
    () => false
  )
}
async function isSameInode(fsImpl: WorkspaceEditCommitFs, a: string, b: string): Promise<boolean> {
  return Promise.all([fsImpl.lstat(a), fsImpl.lstat(b)]).then(
    ([sa, sb]) => sa.ino !== 0 && sa.dev === sb.dev && sa.ino === sb.ino,
    () => false
  )
}
async function assertUnoccupied(fsImpl: WorkspaceEditCommitFs, targetPath: string): Promise<void> {
  if (await pathExists(fsImpl, targetPath)) {
    throw new Error(`Rollback refused to overwrite occupied path: ${targetPath}`)
  }
}
async function ensureParentDirectoriesTracked(
  fsImpl: WorkspaceEditCommitFs,
  filePath: string,
  createdDirs: string[]
): Promise<void> {
  const pathApi = isWindowsStylePath(filePath) ? path.win32 : path.posix
  let current = pathApi.dirname(filePath)
  const missingChain: string[] = []
  while (!(await pathExists(fsImpl, current))) {
    missingChain.push(current)
    const nextParent = pathApi.dirname(current)
    if (nextParent === current) {
      break
    }
    current = nextParent
  }
  for (let i = missingChain.length - 1; i >= 0; i -= 1) {
    await fsImpl.mkdir(missingChain[i])
    createdDirs.push(missingChain[i])
  }
}

async function resolveSymlinkWritePath(
  fsImpl: WorkspaceEditCommitFs,
  fsPath: string,
  logicalPath: string,
  realRoot: string
): Promise<string> {
  if (!(await fsImpl.lstat(fsPath).catch(() => null))?.isSymbolicLink()) {
    return fsPath
  }
  const rawReal = stripExtendedWindowsPrefix(await fsImpl.realpath(fsPath))
  const normReal = normalizeHostFilesystemPath(rawReal)
  if (
    !isInsideOrEqualKey(comparablePathKey(normReal), comparablePathKey(realRoot)) ||
    hasForbiddenGitMetadataSegment(normReal, realRoot)
  ) {
    throw new Error(`Symlink target escaped workspace boundary during commit: ${logicalPath}`)
  }
  return rawReal
}

function rejectedCommitResult(conflictReason: string): LspApplyWorkspaceEditResult {
  return {
    applied: false,
    modifiedDiskPaths: [],
    createdPaths: [],
    deletedPaths: [],
    renamedPaths: [],
    conflictReason
  }
}

export async function executeStagedWorkspaceEditCommit(
  fsImpl: WorkspaceEditCommitFs,
  boundary: Pick<WorkspaceBoundaryContext, 'fsRoot' | 'realRoot'>,
  steps: readonly StagedDiskStep[],
  successResult: LspApplyWorkspaceEditResult
): Promise<LspApplyWorkspaceEditResult> {
  const rootPathApi = isWindowsStylePath(boundary.fsRoot) ? path.win32 : path.posix
  const txStagingDir = rootPathApi.join(boundary.fsRoot, `.orca-lsp-tx-${randomUUID()}`)
  const stagingErr = await fsImpl.mkdir(txStagingDir).then(
    () => null,
    (e: unknown) => (e instanceof Error ? e.message : String(e))
  )
  if (stagingErr !== null) {
    return rejectedCommitResult(
      `Unable to initialize workspace edit staging directory: ${stagingErr}`
    )
  }
  const createdDirs: string[] = []
  const stagedTempByStep = new Map<number, string>()
  const backups: BackupRecord[] = []
  const undoStack: (() => Promise<void>)[] = []
  const occupiedByFailedUndo = new Set<string>()
  let nextBackupSeq = 0
  const allocateBackup = (originalPath: string): BackupRecord => {
    const record = {
      backupPath: rootPathApi.join(txStagingDir, `bak-${nextBackupSeq++}`),
      originalPath,
      restored: false
    }
    backups.push(record)
    return record
  }
  const restoreBackupSafely = async (backup: BackupRecord, targetPath: string): Promise<void> => {
    await assertUnoccupied(fsImpl, targetPath)
    await fsImpl.rename(backup.backupPath, targetPath)
    backup.restored = true
  }

  try {
    for (let idx = 0; idx < steps.length; idx += 1) {
      const step = steps[idx]
      if (step.kind === 'create-file' || step.kind === 'write-file') {
        const tempPath = rootPathApi.join(txStagingDir, `tmp-${idx}`)
        stagedTempByStep.set(idx, tempPath)
        await fsImpl.writeFile(tempPath, step.kind === 'create-file' ? '' : step.content, 'utf8')
        if (step.kind === 'write-file' && step.mode !== undefined) {
          await fsImpl.chmod(tempPath, step.mode).catch(() => undefined)
        }
      }
    }

    for (let idx = 0; idx < steps.length; idx += 1) {
      const step = steps[idx]
      if (step.kind === 'create-file' || step.kind === 'write-file') {
        await ensureParentDirectoriesTracked(fsImpl, step.target.fsPath, createdDirs)
        const writePath =
          step.kind === 'write-file'
            ? await resolveSymlinkWritePath(
                fsImpl,
                step.target.fsPath,
                step.target.logicalPath,
                boundary.realRoot
              )
            : step.target.fsPath
        const tempPath = stagedTempByStep.get(idx)!

        if (await pathExists(fsImpl, writePath)) {
          const backup = allocateBackup(writePath)
          await fsImpl.rename(writePath, backup.backupPath)
          undoStack.push(() => restoreBackupSafely(backup, writePath))
        }
        await fsImpl.rename(tempPath, writePath)
        stagedTempByStep.delete(idx)
        undoStack.push(async () => {
          if (occupiedByFailedUndo.has(comparablePathKey(writePath))) {
            throw new Error(
              `Rollback refused to remove path occupied by un-reverted move: ${writePath}`
            )
          }
          await fsImpl.rm(writePath, { recursive: true, force: true })
        })
        continue
      }

      if (step.kind === 'rename-path') {
        const fromPath = step.from.fsPath
        const toPath = step.to.fsPath
        await ensureParentDirectoriesTracked(fsImpl, toPath, createdDirs)
        const caseOnlySameFile = await isSameInode(fsImpl, fromPath, toPath)
        if (!caseOnlySameFile && (await pathExists(fsImpl, toPath))) {
          const backup = allocateBackup(toPath)
          await fsImpl.rename(toPath, backup.backupPath)
          undoStack.push(() => restoreBackupSafely(backup, toPath))
        }
        await fsImpl.rename(fromPath, toPath)
        undoStack.push(async () => {
          try {
            if (!caseOnlySameFile) {
              await assertUnoccupied(fsImpl, fromPath)
            }
            await fsImpl.rename(toPath, fromPath)
          } catch (error) {
            occupiedByFailedUndo.add(comparablePathKey(toPath))
            throw error
          }
        })
        continue
      }

      const delPath = step.target.fsPath
      const backup = allocateBackup(delPath)
      await fsImpl.rename(delPath, backup.backupPath)
      undoStack.push(() => restoreBackupSafely(backup, delPath))
    }
  } catch (commitError) {
    const rollbackErrors: string[] = []
    for (let i = undoStack.length - 1; i >= 0; i -= 1) {
      await undoStack[i]().catch((undoError: unknown) => rollbackErrors.push(errText(undoError)))
    }
    await Promise.all(
      Array.from(stagedTempByStep.values(), (p) =>
        fsImpl.rm(p, { force: true }).catch(() => undefined)
      )
    )
    for (let i = createdDirs.length - 1; i >= 0; i -= 1) {
      await fsImpl.rmdir(createdDirs[i]).catch(() => undefined)
    }
    const preservedBackups: string[] = []
    for (const backup of backups) {
      if (backup.restored) {
        await fsImpl.rm(backup.backupPath, { recursive: true, force: true }).catch(() => undefined)
      } else if (await pathExists(fsImpl, backup.backupPath)) {
        preservedBackups.push(`${backup.backupPath} (original: ${backup.originalPath})`)
      }
    }
    if (preservedBackups.length === 0) {
      await fsImpl.rmdir(txStagingDir).catch(() => undefined)
    }
    const rbSuffix =
      rollbackErrors.length > 0 ? `; rollback error(s): ${rollbackErrors.join('; ')}` : ''
    const presSuffix =
      preservedBackups.length > 0
        ? `; preserved backup(s) on disk: ${preservedBackups.join(', ')}`
        : ''
    return rejectedCommitResult(
      `Workspace edit rolled back after disk commit error: ${errText(commitError)}${rbSuffix}${presSuffix}`
    )
  }

  await Promise.all([
    ...Array.from(stagedTempByStep.values(), (p) =>
      fsImpl.rm(p, { force: true }).catch(() => undefined)
    ),
    ...backups.map((b) =>
      fsImpl.rm(b.backupPath, { recursive: true, force: true }).catch(() => undefined)
    )
  ])
  await fsImpl.rmdir(txStagingDir).catch(() => undefined)
  return successResult
}
