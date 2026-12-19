// File staging, cleanup, and stale-marker sweep operations for Antigravity slot migration.

import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import * as fs from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { isSafeAntigravityConversationId } from './antigravity-brain-paths'
import {
  ANTIGRAVITY_DB_SUFFIXES,
  antigravityAnnotationPath,
  hasFsCode,
  hasStagedAntigravitySlotDiverged,
  snapAntigravityFile,
  statSafe
} from './antigravity-session-migration-snapshots'

export const ANTIGRAVITY_MIGRATION_BUSY_ERR =
  'Antigravity conversation is changing in another process; try again in a moment.'

export async function removeStagedMigrationFiles(
  slotDir: string,
  convId: string,
  brainIds: readonly string[]
): Promise<void> {
  const base = join(slotDir, 'conversations', `${convId}.db`)
  await Promise.all([
    ...ANTIGRAVITY_DB_SUFFIXES.map((s) =>
      fs.rm(`${base}${s}`, { force: true }).catch(() => undefined)
    ),
    fs.rm(`${base}.migrating`, { force: true }).catch(() => undefined),
    fs.rm(antigravityAnnotationPath(slotDir, convId), { force: true }).catch(() => undefined),
    ...brainIds.map((id) =>
      fs.rm(join(slotDir, 'brain', id), { recursive: true, force: true }).catch(() => undefined)
    )
  ])
}

/** Removes uncommitted staged copies left by an earlier replaced or aborted migration without wiping diverged live slots. */
export async function sweepStaleAntigravityMigrations(
  srcDir: string,
  slotDir: string,
  keepConvId?: string,
  assertCurrent?: () => void
): Promise<void> {
  if (resolve(srcDir) === resolve(slotDir)) {
    return
  }
  const entries = await fs
    .readdir(join(slotDir, 'conversations'), { withFileTypes: true })
    .catch(() => [])
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.db.migrating')) {
      continue
    }
    assertCurrent?.()
    const id = e.name.slice(0, -'.db.migrating'.length)
    if (!isSafeAntigravityConversationId(id) || id === keepConvId) {
      continue
    }
    if (!(await statSafe(fs.lstat(join(srcDir, 'conversations', `${id}.db`))))?.isFile()) {
      continue
    }
    const markerPath = join(slotDir, 'conversations', e.name)
    if (await hasStagedAntigravitySlotDiverged(slotDir, id, assertCurrent)) {
      await fs.rm(markerPath, { force: true }).catch(() => undefined)
      continue
    }
    assertCurrent?.()
    await removeStagedMigrationFiles(slotDir, id, [id])
  }
}

export async function copyAntigravityAnnotationFile(
  srcDir: string,
  slotDir: string,
  convId: string,
  plat: NodeJS.Platform,
  assertCurrent?: () => void
): Promise<{ src: string; snap: string } | null> {
  const srcAnnotation = antigravityAnnotationPath(srcDir, convId)
  const dstAnnotation = antigravityAnnotationPath(slotDir, convId)
  const chmodPrivate = (p: string) => (plat === 'win32' ? Promise.resolve() : fs.chmod(p, 0o600))
  for (let attempt = 0; attempt < 3; attempt++) {
    assertCurrent?.()
    const before = await snapAntigravityFile(srcAnnotation)
    if (before === null) {
      if (attempt === 0) {
        await fs.rm(dstAnnotation, { force: true }).catch(() => undefined)
        return null
      }
      throw new Error(ANTIGRAVITY_MIGRATION_BUSY_ERR)
    }
    const st = await statSafe(fs.lstat(srcAnnotation))
    if (!st?.isFile()) {
      throw new Error(ANTIGRAVITY_MIGRATION_BUSY_ERR)
    }
    await fs.mkdir(dirname(dstAnnotation), { recursive: true, mode: 0o700 })
    const tmp = `${dstAnnotation}.${process.pid}-${randomUUID()}.tmp`
    try {
      await fs.copyFile(srcAnnotation, tmp, constants.COPYFILE_EXCL)
      await chmodPrivate(tmp)
      await fs.utimes(tmp, st.atime, st.mtime)
      if ((await snapAntigravityFile(srcAnnotation)) === before) {
        await fs.rename(tmp, dstAnnotation)
        return { src: srcAnnotation, snap: before }
      }
    } catch (error) {
      await fs.rm(tmp, { force: true }).catch(() => undefined)
      if (hasFsCode(error, 'ENOENT')) {
        continue
      }
      throw error
    }
    await fs.rm(tmp, { force: true }).catch(() => undefined)
  }
  throw new Error(ANTIGRAVITY_MIGRATION_BUSY_ERR)
}
