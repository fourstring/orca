// Transactional SQLite-validated canonical export, journaling, rollback, and offline handoff engine.

import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  COPY_IN_PROGRESS_FILE,
  DB_SUFFIXES,
  DOWNGRADE_HANDOFFS_DIR,
  EXPORT_JOURNALS_DIR,
  RETIRED_HANDOFFS_DIR,
  SLOT_ORIGIN_FILE,
  captureStoreContentFingerprint,
  captureStoreStabilityStamp,
  collectChildBrainIdsStrict,
  compareCodePoint,
  contentFingerprintsEqual,
  createDefaultFsOps,
  describeFingerprintDiff,
  fingerprintTreeStrict,
  hasCode,
  hashFileSha256,
  statSafe,
  validateSqliteDatabase
} from './export-antigravity-slots-fingerprint.mjs'

export { DOWNGRADE_HANDOFFS_DIR, SLOT_ORIGIN_FILE, createDefaultFsOps }

async function writeJsonAtomic(filePath, payload, fsOps) {
  await fsOps.mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.${process.pid}-${randomUUID()}.tmp`
  try {
    await fsOps.writeFile(tmpPath, JSON.stringify(payload, null, 2), {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600
    })
    await fsOps.rename(tmpPath, filePath)
  } catch (error) {
    await fsOps.rm(tmpPath, { force: true }).catch(() => undefined)
    throw error
  }
}

async function copyFilePreserve(src, dst, platform, fsOps) {
  const st = await statSafe(fsOps.lstat(src))
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    return false
  }
  await fsOps.mkdir(dirname(dst), { recursive: true, mode: 0o700 })
  await fsOps.copyFile(src, dst, constants.COPYFILE_EXCL)
  if (platform !== 'win32') {
    await fsOps.chmod(dst, 0o600)
  }
  await fsOps.utimes(dst, st.atime, st.mtime).catch(() => undefined)
  return true
}

async function copyTreeStrict(srcDir, dstDir, platform, fsOps) {
  const st = await statSafe(fsOps.lstat(srcDir))
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    return false
  }
  const walkCopy = async (from, to) => {
    await fsOps.mkdir(to, { recursive: true, mode: 0o700 })
    const entries = (await fsOps.readdir(from, { withFileTypes: true })).sort((a, b) =>
      compareCodePoint(a.name, b.name)
    )
    for (const entry of entries) {
      const srcEntry = join(from, entry.name)
      const dstEntry = join(to, entry.name)
      const entryStat = await statSafe(fsOps.lstat(srcEntry))
      if (!entryStat || entryStat.isSymbolicLink()) {
        continue
      }
      if (entryStat.isDirectory()) {
        await walkCopy(srcEntry, dstEntry)
      } else if (entryStat.isFile()) {
        await fsOps.copyFile(srcEntry, dstEntry, constants.COPYFILE_EXCL)
        if (platform !== 'win32') {
          await fsOps.chmod(dstEntry, 0o600)
        }
        await fsOps.utimes(dstEntry, entryStat.atime, entryStat.mtime).catch(() => undefined)
      }
    }
  }
  await walkCopy(srcDir, dstDir)
  return true
}

async function replaceFileFromCopy(srcPath, destPath, platform, fsOps) {
  const st = await statSafe(fsOps.lstat(srcPath))
  if (!st || !st.isFile()) {
    throw new Error(`Missing transaction payload file: ${srcPath}`)
  }
  await fsOps.mkdir(dirname(destPath), { recursive: true, mode: 0o700 })
  const tmpPath = `${destPath}.${process.pid}-${randomUUID()}.tx-tmp`
  try {
    await fsOps.copyFile(srcPath, tmpPath, constants.COPYFILE_EXCL)
    if (platform !== 'win32') {
      await fsOps.chmod(tmpPath, 0o600)
    }
    await fsOps.utimes(tmpPath, st.atime, st.mtime).catch(() => undefined)
    await fsOps.rename(tmpPath, destPath)
  } catch (error) {
    await fsOps.rm(tmpPath, { force: true }).catch(() => undefined)
    throw error
  }
}

async function replaceTreeFromCopy(srcDir, destDir, platform, fsOps) {
  const parentDir = dirname(destDir)
  await fsOps.mkdir(parentDir, { recursive: true, mode: 0o700 })
  const tag = `${process.pid}-${randomUUID()}`
  const tmpDir = join(parentDir, `.tx-tree-stage-${tag}`)
  const swapOld = join(parentDir, `.tx-tree-old-${tag}`)
  let movedOld = false
  try {
    await copyTreeStrict(srcDir, tmpDir, platform, fsOps)
    if (await statSafe(fsOps.lstat(destDir))) {
      await fsOps.rename(destDir, swapOld)
      movedOld = true
    }
    await fsOps.rename(tmpDir, destDir)
    if (movedOld) {
      await fsOps.rm(swapOld, { recursive: true, force: true }).catch(() => undefined)
    }
  } catch (error) {
    await fsOps.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
    if (movedOld && !(await statSafe(fsOps.lstat(destDir)))) {
      await fsOps.rename(swapOld, destDir).catch(() => undefined)
    }
    throw error
  }
}

/** Rolls back a journaled canonical export, restoring every prior file/tree and removing newly introduced absent sidecars. */
export async function rollbackExportTransaction(txDir, journal, platform, fsOps) {
  for (const target of journal.targets) {
    if (target.priorState === 'present') {
      await (target.kind === 'file'
        ? replaceFileFromCopy(target.backupPath, target.destPath, platform, fsOps)
        : replaceTreeFromCopy(target.backupPath, target.destPath, platform, fsOps))
    } else {
      await fsOps.rm(target.destPath, { recursive: true, force: true })
    }
  }
  // Verify restored files match backed-up fingerprints before retiring the journal.
  for (const target of journal.targets) {
    if (target.priorState === 'present' && target.kind === 'file') {
      const restoredHash = await hashFileSha256(target.destPath, fsOps)
      if (restoredHash !== target.priorHash) {
        throw new Error(
          `Rollback verification mismatch for ${target.destPath}: expected ${target.priorHash}, got ${restoredHash}`
        )
      }
    } else if (target.priorState === 'present' && target.kind === 'dir') {
      const restoredSnap = await fingerprintTreeStrict(target.destPath, fsOps)
      if (restoredSnap !== target.priorHash) {
        throw new Error(`Rollback verification mismatch for directory ${target.destPath}`)
      }
    } else {
      const existsAfterRollback = await statSafe(fsOps.lstat(target.destPath))
      if (existsAfterRollback) {
        throw new Error(`Rollback failed to remove newly introduced path ${target.destPath}`)
      }
    }
  }
  await fsOps.rm(txDir, { recursive: true, force: true })
}

/** Recovers any incomplete prior canonical export journals before reading or exporting again. */
export async function recoverInterruptedExportJournals(canonicalDir, platform, fsOps) {
  const journalsRoot = join(canonicalDir, EXPORT_JOURNALS_DIR)
  const entries = await fsOps
    .readdir(journalsRoot, { withFileTypes: true })
    .catch((error) => (hasCode(error, 'ENOENT', 'ENOTDIR') ? [] : Promise.reject(error)))
  const recovered = []
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue
    }
    const txDir = join(journalsRoot, entry.name)
    const journalPath = join(txDir, 'journal.json')
    const raw = await fsOps
      .readFile(journalPath, 'utf8')
      .catch((error) => (hasCode(error, 'ENOENT', 'ENOTDIR') ? null : Promise.reject(error)))
    if (raw === null) {
      await fsOps.rm(txDir, { recursive: true, force: true }).catch(() => undefined)
      continue
    }
    let journal
    try {
      journal = JSON.parse(raw)
    } catch (error) {
      throw new Error(`Corrupt export journal at ${journalPath}; manual recovery required`, {
        cause: error
      })
    }
    if (journal.phase === 'committing') {
      await rollbackExportTransaction(txDir, journal, platform, fsOps)
      recovered.push(journal.conversationId)
    } else if (journal.phase === 'prepared' || journal.phase === 'committed') {
      await fsOps.rm(txDir, { recursive: true, force: true })
    } else {
      throw new Error(`Unknown export journal phase "${String(journal.phase)}" at ${journalPath}`)
    }
  }
  return recovered
}

async function retireExportedSlotFiles(slotDir, convId, retiredDir, fsOps) {
  await fsOps.mkdir(retiredDir, { recursive: true, mode: 0o700 })
  const moveIfPresent = async (src, rel) => {
    const st = await statSafe(fsOps.lstat(src))
    if (!st || st.isSymbolicLink()) {
      return
    }
    const dst = join(retiredDir, rel)
    await fsOps.mkdir(dirname(dst), { recursive: true, mode: 0o700 })
    await fsOps.rename(src, dst)
  }
  for (const sfx of [...DB_SUFFIXES, '.migrating']) {
    await moveIfPresent(
      join(slotDir, 'conversations', `${convId}.db${sfx}`),
      join('conversations', `${convId}.db${sfx}`)
    )
  }
  await moveIfPresent(
    join(slotDir, 'annotations', `${convId}.pbtxt`),
    join('annotations', `${convId}.pbtxt`)
  )
  await moveIfPresent(join(slotDir, 'brain', convId), join('brain', convId))
}

/**
 * Executes a full transactional, SQLite-validated export of one conversation from `slotDir` to `canonicalDir`,
 * with complete destination journaling, byte-for-byte rollback on any error, offline handoff manifest, and slot retirement.
 */
export async function executeTransactionalCanonicalExport({
  slotDir,
  canonicalDir,
  convId,
  platform,
  fsOps
}) {
  await recoverInterruptedExportJournals(canonicalDir, platform, fsOps)

  const copyMarker = await statSafe(fsOps.lstat(join(slotDir, COPY_IN_PROGRESS_FILE)))
  if (copyMarker) {
    throw new Error(
      `Refusing export for ${convId}: slot ${slotDir} has an active copy-in-progress marker`
    )
  }

  const slotChildIds = await collectChildBrainIdsStrict(join(slotDir, 'brain'), convId, fsOps)
  const canonChildIds = await collectChildBrainIdsStrict(join(canonicalDir, 'brain'), convId, fsOps)
  const allChildIds = [...new Set([...slotChildIds, ...canonChildIds])].sort(compareCodePoint)

  const srcStabilityBefore = await captureStoreStabilityStamp(slotDir, convId, fsOps, slotChildIds)
  const srcFingerprint = await captureStoreContentFingerprint(slotDir, convId, fsOps, slotChildIds)

  const journalsRoot = join(canonicalDir, EXPORT_JOURNALS_DIR)
  await fsOps.mkdir(journalsRoot, { recursive: true, mode: 0o700 })
  const txTag = `${convId}-${process.pid}-${randomUUID()}`
  const txDir = join(journalsRoot, txTag)
  const stagedRoot = join(txDir, 'staged')
  const backupRoot = join(txDir, 'backup')
  const journalPath = join(txDir, 'journal.json')

  let journal = null
  let committing = false
  try {
    await fsOps.mkdir(stagedRoot, { recursive: true, mode: 0o700 })
    await fsOps.mkdir(backupRoot, { recursive: true, mode: 0o700 })

    // 1. Stage complete replacement inside canonicalDir's transaction directory.
    const stagedFiles = new Map()
    for (const sfx of DB_SUFFIXES) {
      const src = join(slotDir, 'conversations', `${convId}.db${sfx}`)
      const dst = join(stagedRoot, 'conversations', `${convId}.db${sfx}`)
      const copied = await copyFilePreserve(src, dst, platform, fsOps)
      if (!copied && sfx === '') {
        throw new Error(`Missing source conversation database: ${src}`)
      }
      if (copied) {
        stagedFiles.set(`db:${sfx}`, dst)
      }
    }
    const annotationCopied = await copyFilePreserve(
      join(slotDir, 'annotations', `${convId}.pbtxt`),
      join(stagedRoot, 'annotations', `${convId}.pbtxt`),
      platform,
      fsOps
    )
    const brainCopied = await copyTreeStrict(
      join(slotDir, 'brain', convId),
      join(stagedRoot, 'brain', convId),
      platform,
      fsOps
    )
    const stagedChildIds = []
    for (const childId of slotChildIds) {
      if (
        await copyTreeStrict(
          join(slotDir, 'brain', childId),
          join(stagedRoot, 'brain', childId),
          platform,
          fsOps
        )
      ) {
        stagedChildIds.push(childId)
      }
    }

    // 2. Verify writer quiescence: source slot must not have mutated while staging.
    const srcStabilityAfter = await captureStoreStabilityStamp(slotDir, convId, fsOps, slotChildIds)
    if (srcStabilityAfter !== srcStabilityBefore) {
      throw new Error(
        `Source slot ${slotDir} changed during export for ${convId}; stop Orca and Antigravity writers and retry.`
      )
    }

    // 3. Validate staged SQLite DB integrity BEFORE touching canonical destination.
    await validateSqliteDatabase(stagedRoot, convId, fsOps)

    // 4. Snapshot & backup complete prior destination (including explicit absent-sidecar records).
    const targets = []
    const recordFileTarget = async (destPath, backupRel, stagedPath) => {
      const priorStat = await statSafe(fsOps.lstat(destPath))
      const backupPath = join(backupRoot, backupRel)
      let priorState = 'absent'
      let priorHash = null
      if (priorStat && !priorStat.isSymbolicLink() && priorStat.isFile()) {
        priorState = 'present'
        await copyFilePreserve(destPath, backupPath, platform, fsOps)
        priorHash = await hashFileSha256(backupPath, fsOps)
      }
      targets.push({
        kind: 'file',
        destPath,
        backupPath,
        stagedPath,
        priorState,
        priorHash
      })
    }
    const recordDirTarget = async (destPath, backupRel, stagedPath) => {
      const priorStat = await statSafe(fsOps.lstat(destPath))
      const backupPath = join(backupRoot, backupRel)
      let priorState = 'absent'
      let priorHash = null
      if (priorStat && !priorStat.isSymbolicLink() && priorStat.isDirectory()) {
        priorState = 'present'
        await copyTreeStrict(destPath, backupPath, platform, fsOps)
        priorHash = await fingerprintTreeStrict(backupPath, fsOps)
      }
      targets.push({
        kind: 'dir',
        destPath,
        backupPath,
        stagedPath,
        priorState,
        priorHash
      })
    }

    // Record DB targets: sidecars first, main DB last (while backup holds the complete prior generation).
    for (const sfx of ['-wal', '-shm', '-journal', '']) {
      await recordFileTarget(
        join(canonicalDir, 'conversations', `${convId}.db${sfx}`),
        join('conversations', `${convId}.db${sfx}`),
        stagedFiles.get(`db:${sfx}`) ?? null
      )
    }
    await recordFileTarget(
      join(canonicalDir, 'annotations', `${convId}.pbtxt`),
      join('annotations', `${convId}.pbtxt`),
      annotationCopied ? join(stagedRoot, 'annotations', `${convId}.pbtxt`) : null
    )
    await recordDirTarget(
      join(canonicalDir, 'brain', convId),
      join('brain', convId),
      brainCopied ? join(stagedRoot, 'brain', convId) : null
    )
    for (const childId of allChildIds) {
      await recordDirTarget(
        join(canonicalDir, 'brain', childId),
        join('brain', childId),
        stagedChildIds.includes(childId) ? join(stagedRoot, 'brain', childId) : null
      )
    }

    journal = {
      version: 1,
      phase: 'prepared',
      conversationId: convId,
      slotDir: resolve(slotDir),
      canonicalDir: resolve(canonicalDir),
      createdAt: new Date().toISOString(),
      targets
    }
    await writeJsonAtomic(journalPath, journal, fsOps)

    // 5. Commit phase: publish all targets under full rollback protection.
    committing = true
    journal = { ...journal, phase: 'committing' }
    await writeJsonAtomic(journalPath, journal, fsOps)

    for (const target of journal.targets) {
      if (target.stagedPath === null) {
        await fsOps.rm(target.destPath, { recursive: true, force: true })
      } else if (target.kind === 'file') {
        await replaceFileFromCopy(target.stagedPath, target.destPath, platform, fsOps)
      } else {
        await replaceTreeFromCopy(target.stagedPath, target.destPath, platform, fsOps)
      }
    }

    // 6. Validate exported SQLite DB and verify destination content matches source fingerprint!
    await validateSqliteDatabase(canonicalDir, convId, fsOps)
    const publishedFingerprint = await captureStoreContentFingerprint(
      canonicalDir,
      convId,
      fsOps,
      slotChildIds
    )
    if (!contentFingerprintsEqual(publishedFingerprint, srcFingerprint)) {
      const diffs = describeFingerprintDiff(publishedFingerprint, srcFingerprint)
      throw new Error(
        `Exported canonical verification mismatch for ${convId} (${diffs.join(', ')})`
      )
    }

    // 7. Write offline handoff manifest FIRST, then retire active slot files non-destructively.
    const retiredDir = join(
      slotDir,
      RETIRED_HANDOFFS_DIR,
      `${convId}-${Date.now()}-${randomUUID().slice(0, 8)}`
    )
    const handoffManifest = {
      version: 1,
      state: 'handed-off-to-canonical',
      conversationId: convId,
      canonicalAppDataDir: resolve(canonicalDir),
      slotDir: resolve(slotDir),
      handedOffAt: new Date().toISOString(),
      retiredArchiveDir: retiredDir,
      exportedFingerprint: srcFingerprint
    }
    const handoffPath = join(slotDir, DOWNGRADE_HANDOFFS_DIR, `${convId}.json`)
    await writeJsonAtomic(handoffPath, handoffManifest, fsOps)
    await retireExportedSlotFiles(slotDir, convId, retiredDir, fsOps)

    journal = { ...journal, phase: 'committed' }
    await writeJsonAtomic(journalPath, journal, fsOps)
    await fsOps.rm(txDir, { recursive: true, force: true })

    return {
      brainCopied,
      childBrainCount: stagedChildIds.length,
      annotationCopied,
      handoffPath,
      retiredArchiveDir: retiredDir,
      exportedFingerprint: srcFingerprint
    }
  } catch (error) {
    if (committing && journal) {
      try {
        await rollbackExportTransaction(txDir, journal, platform, fsOps)
      } catch (rollbackError) {
        throw new Error(
          `Canonical export failed (${error instanceof Error ? error.message : String(error)}) AND rollback failed (${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)})`,
          { cause: error }
        )
      }
    } else {
      await fsOps.rm(txDir, { recursive: true, force: true }).catch(() => undefined)
    }
    throw error
  }
}
