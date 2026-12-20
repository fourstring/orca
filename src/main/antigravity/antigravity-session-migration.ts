// Recoverable lazy migration of an Antigravity conversation (.db + WAL/SHM + annotations + brain/subagents/swarm)
// into a per-chat slot, guarding against concurrent writes, diverged live slots, unknown evidence, and downgrade handoffs.

import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import * as fs from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { isSafeAntigravityConversationId } from './antigravity-brain-paths'
import { archiveAndRemoveCanonicalConversation } from './antigravity-session-migration-archive'
import {
  captureStagedSlotSnapshot,
  classifyStagedAntigravitySlot,
  writeStagedAntigravityMarker
} from './antigravity-session-migration-classifier'
import {
  ANTIGRAVITY_MIGRATION_BUSY_ERR,
  copyAntigravityAnnotationFile,
  copyAntigravityBrainTree,
  removeStagedMigrationFiles,
  sweepStaleAntigravityMigrations
} from './antigravity-session-migration-files'
import {
  consumeSiblingAntigravityDowngradeHandoffs,
  reconcileAntigravityDowngradeHandoff
} from './antigravity-session-migration-handoff'
import {
  ANTIGRAVITY_DB_SUFFIXES,
  antigravityAnnotationPath,
  collectAntigravityChildBrainIdsStrict,
  filterOwnedAntigravityChildBrainIds,
  hasFsCode,
  snapAntigravityDb,
  statSafe
} from './antigravity-session-migration-snapshots'
import {
  quarantineAntigravitySlotEvidence,
  readAntigravityDowngradeHandoffStrict,
  removeAntigravityDowngradeHandoff
} from './antigravity-slot-handoff-manifest'
import { recordCommittedConversationInSlotOrigin } from './antigravity-slot-origin-manifest'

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

  const srcDb = join(srcDir, 'conversations', `${convId}.db`)
  const handoff = move ? await readAntigravityDowngradeHandoffStrict(slotDir, convId) : null
  if (handoff) {
    await reconcileAntigravityDowngradeHandoff({
      handoff,
      srcDir,
      slotDir,
      convId,
      srcDb,
      hasDest: Boolean(hasDest),
      hasMarker: Boolean(hasMarker),
      assertCurrent
    })
  } else {
    if (hasDest && !hasMarker) {
      // Recover any annotation sidecar left stranded in canonical; propagate non-ENOENT access errors.
      if (!(await statSafe(fs.lstat(antigravityAnnotationPath(slotDir, convId))))) {
        await copyAntigravityAnnotationFile(srcDir, slotDir, convId, plat, assertCurrent)
      }
      return undefined
    }
    if (hasDest && hasMarker) {
      const status = await classifyStagedAntigravitySlot(slotDir, convId, assertCurrent, {
        srcDir,
        slotDir
      })
      if (status.state === 'changed') {
        // Live slot already advanced past the staged snapshot: clear stale marker and never rewind it.
        await fs.rm(marker, { force: true })
        return undefined
      }
      if (status.state === 'unknown') {
        await quarantineAntigravitySlotEvidence(slotDir, convId, status).catch(() => undefined)
        throw new Error(
          `Refusing to replace Antigravity slot for ${convId}: staged migration state is unknown (${status.reason})`
        )
      }
    }
  }

  if (!(await statSafe(fs.lstat(srcDb)))?.isFile()) {
    return undefined
  }
  const brainSnaps: { id: string; path: string; snap: string }[] = []
  const stagedChildBrainIds: string[] = []
  let stagedOwnBrain = false
  const ownBrainSnap = await copyAntigravityBrainTree(srcDir, slotDir, convId, assertCurrent)
  if (ownBrainSnap) {
    brainSnaps.push(ownBrainSnap)
    stagedOwnBrain = true
    const rawChildIds = await collectAntigravityChildBrainIdsStrict(join(srcDir, 'brain'), convId)
    for (const child of await filterOwnedAntigravityChildBrainIds(rawChildIds, {
      srcDir,
      slotDir
    })) {
      const childSnap = await copyAntigravityBrainTree(srcDir, slotDir, child, assertCurrent)
      if (childSnap) {
        brainSnaps.push(childSnap)
        stagedChildBrainIds.push(child)
      }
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
          const snapshot = await captureStagedSlotSnapshot(
            slotDir,
            convId,
            assertCurrent,
            stagedChildBrainIds,
            { srcDir, slotDir }
          )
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
      if (handoff) {
        // Consume sibling and primary handoffs durably before clearing marker or archiving canonical.
        await consumeSiblingAntigravityDowngradeHandoffs(handoff, slotDir, convId, plat)
        await removeAntigravityDowngradeHandoff(slotDir, convId)
      }
      // Durable promotion first: removing the marker must succeed before turns are admitted; never swallow errors.
      await fs.rm(marker, { force: true })
      done = true
      const committedDb = dbResult
      const committedBrains = brainSnaps.splice(0)
      const committedAnnotation = annotationSnap
      dbResult = null
      annotationSnap = null
      await recordCommittedConversationInSlotOrigin(slotDir, convId).catch((error) => {
        console.warn(
          '[antigravity] failed to update slot origin manifest after commit:',
          convId,
          error
        )
      })
      // Optional canonical archival/cleanup runs only after durable promotion and handoff consumption.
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
      const [hasMark, hasSrc, status] = await Promise.all([
        statSafe(fs.lstat(marker)),
        statSafe(fs.lstat(srcDb)),
        classifyStagedAntigravitySlot(slotDir, convId, assertCurrent, { srcDir, slotDir })
      ])
      assertCurrent?.()
      done = true
      brainSnaps.length = 0
      dbResult = null
      annotationSnap = null
      if (hasMark?.isFile() && hasSrc?.isFile()) {
        if (status.state === 'changed') {
          await fs.rm(marker, { force: true }).catch(() => undefined)
        } else if (status.state === 'unknown') {
          await quarantineAntigravitySlotEvidence(slotDir, convId, status).catch(() => undefined)
        } else {
          await removeStagedMigrationFiles(slotDir, convId, stagedOwnBrain ? [convId] : [])
        }
      }
    }
  }
}
