// Archives unchanged canonical Antigravity files into a read-only backup before removing active copies.

import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import * as fs from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { copyPath } from '../../shared/copy-path'
import {
  snapAntigravityDb,
  snapAntigravityFile,
  snapAntigravityTree,
  statSafe
} from './antigravity-session-migration-snapshots'

export const PRE_SLOT_MIGRATION_BACKUP_DIR = 'pre-slot-migration-backup'

export type CanonicalArchiveInput = {
  srcDir: string
  slotDir: string
  convId: string
  dbSnap: string
  dbFiles: readonly string[]
  brainSnaps: readonly { id: string; path: string; snap: string }[]
  annotationSnap: { src: string; snap: string } | null
  plat: NodeJS.Platform
}

async function copyFileForArchive(src: string, dst: string, plat: NodeJS.Platform): Promise<void> {
  const st = await statSafe(fs.lstat(src))
  if (!st?.isFile()) {
    return
  }
  await fs.mkdir(dirname(dst), { recursive: true, mode: 0o700 })
  await fs.copyFile(src, dst, constants.COPYFILE_EXCL)
  await fs.utimes(dst, st.atime, st.mtime).catch(() => undefined)
  // Keep POSIX files read-only; leave Windows attributes writable so temp/slot rm never hits EPERM.
  if (plat !== 'win32') {
    await fs.chmod(dst, 0o400).catch(() => undefined)
  }
}

async function markTreeFilesReadOnlyPosix(dir: string, plat: NodeJS.Platform): Promise<void> {
  if (plat === 'win32') {
    return
  }
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      await markTreeFilesReadOnlyPosix(full, plat)
    } else if (entry.isFile()) {
      await fs.chmod(full, 0o400).catch(() => undefined)
    }
  }
}

async function resolveBackupTargetDir(backupRoot: string, convId: string): Promise<string> {
  const preferred = join(backupRoot, convId)
  if (!(await statSafe(fs.lstat(preferred)))) {
    return preferred
  }
  return join(backupRoot, `${convId}-${Date.now()}-${randomUUID().slice(0, 8)}`)
}

const hasIndependentCanonicalDb = async (
  srcDir: string,
  convId: string,
  brainId: string
): Promise<boolean> =>
  brainId !== convId &&
  Boolean(await statSafe(fs.lstat(join(srcDir, 'conversations', `${brainId}.db`))))

export async function archiveAndRemoveCanonicalConversation(
  input: CanonicalArchiveInput
): Promise<void> {
  const { srcDir, slotDir, convId, dbSnap, dbFiles, brainSnaps, annotationSnap, plat } = input
  if ((await snapAntigravityDb(srcDir, convId)) !== dbSnap) {
    return
  }
  const unchangedBrains: { id: string; path: string; snap: string }[] = []
  for (const brain of brainSnaps) {
    if (
      !(await hasIndependentCanonicalDb(srcDir, convId, brain.id)) &&
      (await snapAntigravityTree(brain.path)) === brain.snap
    ) {
      unchangedBrains.push(brain)
    }
  }
  const unchangedAnnotation =
    annotationSnap && (await snapAntigravityFile(annotationSnap.src)) === annotationSnap.snap
      ? annotationSnap
      : null

  const backupRoot = join(srcDir, PRE_SLOT_MIGRATION_BACKUP_DIR)
  await fs.mkdir(backupRoot, { recursive: true, mode: 0o700 })
  const tmpDir = join(backupRoot, `.tmp-${convId}-${process.pid}-${randomUUID()}`)
  let publishedDir: string | null = null
  try {
    await fs.mkdir(tmpDir, { recursive: true, mode: 0o700 })
    for (const filePath of dbFiles) {
      await copyFileForArchive(filePath, join(tmpDir, 'conversations', basename(filePath)), plat)
    }
    if (unchangedAnnotation) {
      await copyFileForArchive(
        unchangedAnnotation.src,
        join(tmpDir, 'annotations', basename(unchangedAnnotation.src)),
        plat
      )
    }
    for (const brain of unchangedBrains) {
      const dstBrain = join(tmpDir, 'brain', brain.id)
      await fs.mkdir(dirname(dstBrain), { recursive: true, mode: 0o700 })
      await copyPath(brain.path, dstBrain, {
        recursive: true,
        force: true,
        preserveTimestamps: true,
        filter: async (p) => !(await statSafe(fs.lstat(p)))?.isSymbolicLink()
      })
      await markTreeFilesReadOnlyPosix(dstBrain, plat)
    }
    const manifestPath = join(tmpDir, 'manifest.json')
    await fs.writeFile(
      manifestPath,
      JSON.stringify(
        {
          version: 1,
          conversationId: convId,
          archivedAt: new Date().toISOString(),
          sourceDir: srcDir,
          slotDir
        },
        null,
        2
      ),
      { flag: 'wx', mode: plat === 'win32' ? 0o600 : 0o400 }
    )
    const targetDir = await resolveBackupTargetDir(backupRoot, convId)
    await fs.rename(tmpDir, targetDir)
    publishedDir = targetDir
  } catch (error) {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }

  // Re-verify canonical DB was not modified while archiving before removing active canonical files.
  if ((await snapAntigravityDb(srcDir, convId)) !== dbSnap) {
    await fs.rm(publishedDir, { recursive: true, force: true }).catch(() => undefined)
    return
  }

  const [mainDb, ...sidecars] = dbFiles
  let mainRemoved = false
  if (mainDb) {
    try {
      await fs.rm(mainDb, { force: true })
      mainRemoved = true
    } catch {
      mainRemoved = false
    }
  }
  if (!mainRemoved) {
    return
  }
  await Promise.all(sidecars.map((p) => fs.rm(p, { force: true }).catch(() => undefined)))
  if (
    unchangedAnnotation &&
    (await snapAntigravityFile(unchangedAnnotation.src)) === unchangedAnnotation.snap
  ) {
    await fs.rm(unchangedAnnotation.src, { force: true }).catch(() => undefined)
  }
  for (const brain of unchangedBrains) {
    if (
      !(await hasIndependentCanonicalDb(srcDir, convId, brain.id)) &&
      (await snapAntigravityTree(brain.path)) === brain.snap
    ) {
      await fs.rm(brain.path, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}
