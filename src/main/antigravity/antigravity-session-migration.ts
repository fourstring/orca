// Recoverable lazy migration of an Antigravity conversation (.db + WAL/SHM + annotations + brain/subagents/swarm)
// into a per-chat slot, guarding against concurrent writes, diverged live slots, and cancelled launches.

import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import * as fs from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { copyPath } from '../../shared/copy-path'
import { isSafeAntigravityConversationId } from './antigravity-brain-paths'
import { archiveAndRemoveCanonicalConversation } from './antigravity-session-migration-archive'
import {
  ANTIGRAVITY_MIGRATION_BUSY_ERR,
  copyAntigravityAnnotationFile,
  removeStagedMigrationFiles,
  sweepStaleAntigravityMigrations
} from './antigravity-session-migration-files'
import {
  ANTIGRAVITY_DB_SUFFIXES,
  antigravityAnnotationPath,
  captureStagedSlotSnapshot,
  collectAntigravityChildBrainIds,
  hasFsCode,
  hasStagedAntigravitySlotDiverged,
  snapAntigravityDb,
  snapAntigravityTree,
  statSafe,
  writeStagedAntigravityMarker
} from './antigravity-session-migration-snapshots'

export {
  copyAntigravityAnnotationFile,
  removeStagedMigrationFiles,
  sweepStaleAntigravityMigrations
}

export type StagedAntigravityMigration = {
  commit: () => Promise<void>
  discard: () => Promise<void>
}

export async function stageAntigravitySessionMigration(
  srcDir: string,
  slotDir: string,
  convId: string,
  move: boolean,
  plat: NodeJS.Platform,
  assertCurrent?: () => void
): Promise<StagedAntigravityMigration | undefined> {
  assertCurrent?.()
  const destDb = join(slotDir, 'conversations', `${convId}.db`)
  const marker = `${destDb}.migrating`
  const [hasDest, hasMarker, srcConvDir, srcBrainDir, srcAnnotationsDir] = await Promise.all([
    statSafe(fs.lstat(destDb)),
    statSafe(fs.lstat(marker)),
    statSafe(fs.lstat(join(srcDir, 'conversations'))),
    statSafe(fs.lstat(join(srcDir, 'brain'))),
    statSafe(fs.lstat(join(srcDir, 'annotations')))
  ])
  if (
    !isSafeAntigravityConversationId(convId) ||
    resolve(srcDir) === resolve(slotDir) ||
    (srcConvDir && (srcConvDir.isSymbolicLink() || !srcConvDir.isDirectory())) ||
    (srcBrainDir && (srcBrainDir.isSymbolicLink() || !srcBrainDir.isDirectory())) ||
    (srcAnnotationsDir && (srcAnnotationsDir.isSymbolicLink() || !srcAnnotationsDir.isDirectory()))
  ) {
    return undefined
  }
  if (hasDest && !hasMarker) {
    // Recover any annotation sidecar left stranded in canonical by earlier builds without rewriting the live DB.
    if (!(await statSafe(fs.lstat(antigravityAnnotationPath(slotDir, convId))))) {
      await copyAntigravityAnnotationFile(srcDir, slotDir, convId, plat, assertCurrent).catch(
        () => undefined
      )
    }
    return undefined
  }
  if (
    hasDest &&
    hasMarker &&
    (await hasStagedAntigravitySlotDiverged(slotDir, convId, assertCurrent))
  ) {
    // Live slot already advanced past the staged snapshot: clear stale marker and never rewind it.
    await fs.rm(marker, { force: true })
    return undefined
  }
  const srcDb = join(srcDir, 'conversations', `${convId}.db`)
  if (!(await statSafe(fs.lstat(srcDb)))?.isFile()) {
    return undefined
  }
  const brainSnaps: { id: string; path: string; snap: string }[] = []
  let stagedOwnBrain = false
  const copyBrain = async (id: string) => {
    assertCurrent?.()
    const srcBrain = join(srcDir, 'brain', id)
    const destBrain = join(slotDir, 'brain', id)
    await fs.rm(destBrain, { recursive: true, force: true })
    for (let attempt = 0; attempt < 3; attempt++) {
      assertCurrent?.()
      const before = await snapAntigravityTree(srcBrain, assertCurrent)
      if (before === null) {
        if (attempt === 0) {
          return false
        }
        throw new Error(ANTIGRAVITY_MIGRATION_BUSY_ERR)
      }
      if (attempt > 0) {
        await fs.rm(destBrain, { recursive: true, force: true })
      }
      await copyPath(srcBrain, destBrain, {
        recursive: true,
        force: true,
        filter: async (p) => (assertCurrent?.(), !(await statSafe(fs.lstat(p)))?.isSymbolicLink())
      })
      if ((await snapAntigravityTree(srcBrain, assertCurrent)) === before) {
        brainSnaps.push({ id, path: srcBrain, snap: before })
        return true
      }
    }
    await fs.rm(destBrain, { recursive: true, force: true }).catch(() => undefined)
    throw new Error(ANTIGRAVITY_MIGRATION_BUSY_ERR)
  }
  if (await copyBrain(convId)) {
    stagedOwnBrain = true
    for (const child of await collectAntigravityChildBrainIds(join(srcDir, 'brain'), convId)) {
      await copyBrain(child)
    }
  }
  let annotationSnap = await copyAntigravityAnnotationFile(
    srcDir,
    slotDir,
    convId,
    plat,
    assertCurrent
  )
  const chmodPrivate = (p: string) => (plat === 'win32' ? Promise.resolve() : fs.chmod(p, 0o600))
  const convDir = join(slotDir, 'conversations')
  let dbResult: { snap: string; files: string[] } | null = null
  for (let attempt = 0; attempt < 3; attempt++) {
    assertCurrent?.()
    const before = await snapAntigravityDb(srcDir, convId)
    const st = await statSafe(fs.lstat(srcDb))
    if (!st?.isFile()) {
      return undefined
    }
    const tag = `${process.pid}-${randomUUID()}.tmp`
    const staged: {
      sfx: (typeof ANTIGRAVITY_DB_SUFFIXES)[number]
      src: string
      tmp: string
      dst: string
    }[] = []
    let gone = false
    try {
      for (const sfx of ANTIGRAVITY_DB_SUFFIXES) {
        assertCurrent?.()
        const src = `${srcDb}${sfx}`
        if (sfx !== '' && !(await statSafe(fs.lstat(src)))?.isFile()) {
          continue
        }
        const tmp = join(convDir, `${convId}.db${sfx}.${tag}`)
        try {
          await fs.copyFile(src, tmp, constants.COPYFILE_EXCL)
        } catch (e) {
          if (hasFsCode(e, 'ENOENT')) {
            gone = true
            break
          }
          throw e
        }
        await chmodPrivate(tmp)
        if (sfx === '') {
          await fs.utimes(tmp, st.atime, st.mtime)
        }
        staged.push({ sfx, src, tmp, dst: `${destDb}${sfx}` })
      }
      if (!gone && (await snapAntigravityDb(srcDir, convId)) === before) {
        if (move) {
          await writeStagedAntigravityMarker(marker, { version: 1, stage: 'staging' }, tag)
        }
        const present = new Set(staged.map((f) => f.sfx))
        for (const sfx of ANTIGRAVITY_DB_SUFFIXES) {
          if (sfx !== '' && !present.has(sfx)) {
            await fs.rm(`${destDb}${sfx}`, { force: true })
          }
        }
        for (const f of staged) {
          if (f.sfx !== '') {
            await fs.rename(f.tmp, f.dst)
          }
        }
        const main = staged[0]
        if (main) {
          await fs.rename(main.tmp, main.dst)
        }
        if (move) {
          const snapshot = await captureStagedSlotSnapshot(slotDir, convId, assertCurrent)
          await writeStagedAntigravityMarker(marker, snapshot, `${tag}-snap`)
        }
        dbResult = { snap: before, files: staged.map((f) => f.src) }
        break
      }
    } catch (e) {
      await Promise.all(staged.map((f) => fs.rm(f.tmp, { force: true }).catch(() => undefined)))
      throw e
    }
    await Promise.all(staged.map((f) => fs.rm(f.tmp, { force: true }).catch(() => undefined)))
  }
  if (!dbResult) {
    throw new Error(ANTIGRAVITY_MIGRATION_BUSY_ERR)
  }
  let done = false
  if (!move) {
    return undefined
  }
  return {
    commit: async () => {
      assertCurrent?.()
      if (done || !dbResult) {
        return
      }
      // Durable promotion first: removing the marker must succeed before turns are admitted; never swallow errors.
      await fs.rm(marker, { force: true })
      done = true
      const committedDb = dbResult
      const committedBrains = brainSnaps.splice(0)
      const committedAnnotation = annotationSnap
      dbResult = null
      annotationSnap = null
      // Optional canonical archival/cleanup runs after durable promotion; transient source I/O errors cannot un-promote.
      await archiveAndRemoveCanonicalConversation({
        srcDir,
        slotDir,
        convId,
        dbSnap: committedDb.snap,
        dbFiles: committedDb.files,
        brainSnaps: committedBrains,
        annotationSnap: committedAnnotation,
        plat
      }).catch((error) => {
        console.warn('[antigravity] canonical archive after slot promotion failed:', convId, error)
      })
    },
    discard: async () => {
      assertCurrent?.()
      if (done) {
        return
      }
      const [hasMark, hasSrc, diverged] = await Promise.all([
        statSafe(fs.lstat(marker)),
        statSafe(fs.lstat(srcDb)),
        hasStagedAntigravitySlotDiverged(slotDir, convId, assertCurrent)
      ])
      assertCurrent?.()
      done = true
      brainSnaps.length = 0
      dbResult = null
      annotationSnap = null
      if (hasMark?.isFile() && hasSrc?.isFile()) {
        await (diverged
          ? fs.rm(marker, { force: true }).catch(() => undefined)
          : removeStagedMigrationFiles(slotDir, convId, stagedOwnBrain ? [convId] : []))
      }
    }
  }
}
