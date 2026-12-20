// Transactional SQLite-validated canonical export, journaling, rollback, and offline handoff engine.

import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  DB_SUFFIXES,
  DOWNGRADE_HANDOFFS_DIR,
  EXPORT_JOURNALS_DIR,
  RETIRED_HANDOFFS_DIR,
  SLOT_ORIGIN_FILE,
  captureStoreContentFingerprint,
  captureStoreStabilityStamp,
  checkSlotCopyInProgressEligibility,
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
import {
  completeCanonicalPublishedRetirement,
  writeJsonAtomic
} from './export-antigravity-slots-recovery.mjs'

export { DOWNGRADE_HANDOFFS_DIR, SLOT_ORIGIN_FILE, createDefaultFsOps }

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

/** Rolls back a pre-retirement `committing` export, restoring every prior canonical target byte-for-byte. */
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

/** Recovers any incomplete prior canonical export journals: rolls back `committing`, forward-completes `canonical-published-retiring`. */
export async function recoverInterruptedExportJournals(canonicalDir, platform, fsOps) {
  const resolvedHome = resolve(canonicalDir)
  const journalsRoot = join(resolvedHome, EXPORT_JOURNALS_DIR)
  const entries = (
    await fsOps
      .readdir(journalsRoot, { withFileTypes: true })
      .catch((error) => (hasCode(error, 'ENOENT', 'ENOTDIR') ? [] : Promise.reject(error)))
  ).sort((a, b) => compareCodePoint(a.name, b.name))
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
      recovered.push({
        action: 'rolled-back',
        conversationId: journal.conversationId,
        canonicalDir: resolvedHome,
        slotDir: typeof journal.slotDir === 'string' ? resolve(journal.slotDir) : null
      })
    } else if (journal.phase === 'canonical-published-retiring') {
      const completed = await completeCanonicalPublishedRetirement(
        txDir,
        journalPath,
        journal,
        fsOps
      )
      recovered.push({ action: 'completed-retirement', ...completed })
    } else if (journal.phase === 'prepared' || journal.phase === 'committed') {
      await fsOps.rm(txDir, { recursive: true, force: true })
    } else {
      throw new Error(`Unknown export journal phase "${String(journal.phase)}" at ${journalPath}`)
    }
  }
  return recovered
}

async function verifyAllSlotsStable(allSlotDirs, convId, childIdsBySlot, beforeBySlot, fsOps) {
  for (const dir of allSlotDirs) {
    const after = await captureStoreStabilityStamp(dir, convId, fsOps, childIdsBySlot.get(dir))
    if (after !== beforeBySlot.get(dir)) {
      throw new Error(
        `Source slot ${dir} changed during export for ${convId}; stop Orca and Antigravity writers and retry.`
      )
    }
  }
}

async function recordPriorCanonicalTargets({
  canonicalDir,
  convId,
  backupRoot,
  stagedRoot,
  stagedFiles,
  annotationCopied,
  brainCopied,
  allChildIds,
  stagedChildIds,
  platform,
  fsOps
}) {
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
    targets.push({ kind: 'file', destPath, backupPath, stagedPath, priorState, priorHash })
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
    targets.push({ kind: 'dir', destPath, backupPath, stagedPath, priorState, priorHash })
  }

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
  return targets
}

/**
 * Executes a full transactional, SQLite-validated export (or identical-copy handoff) of one conversation
 * from `slotDir` (and any identical/superseded duplicate slots) to `canonicalDir`, with pre-retirement
 * canonical rollback and forward-completable post-publish retirement journaling.
 */
export async function executeTransactionalCanonicalExport({
  slotDir,
  canonicalDir,
  convId,
  platform,
  fsOps,
  mode = 'publish',
  wasOverwrite = false,
  extraRetireSlotDirs = [],
  supersededSlotDirs = []
}) {
  const primarySlotDir = resolve(slotDir)
  const resolvedCanonicalDir = resolve(canonicalDir)
  await recoverInterruptedExportJournals(resolvedCanonicalDir, platform, fsOps)

  const allRetireSlotDirs = [
    ...new Set([
      primarySlotDir,
      ...extraRetireSlotDirs.map((dir) => resolve(dir)),
      ...supersededSlotDirs.map((dir) => resolve(dir))
    ])
  ]
  for (const dir of allRetireSlotDirs) {
    const eligibility = await checkSlotCopyInProgressEligibility(dir, fsOps)
    if (!eligibility.eligible) {
      throw new Error(
        `Refusing export for ${convId}: slot ${dir} has an active copy-in-progress marker (${eligibility.markerPath})`
      )
    }
  }

  const childIdsBySlot = new Map()
  for (const dir of allRetireSlotDirs) {
    childIdsBySlot.set(dir, await collectChildBrainIdsStrict(join(dir, 'brain'), convId, fsOps))
  }
  const slotChildIds = childIdsBySlot.get(primarySlotDir)
  const canonChildIds = await collectChildBrainIdsStrict(
    join(resolvedCanonicalDir, 'brain'),
    convId,
    fsOps
  )
  const allChildIds = [...new Set([...slotChildIds, ...canonChildIds])].sort(compareCodePoint)

  const srcStabilityBeforeBySlot = new Map()
  for (const dir of allRetireSlotDirs) {
    srcStabilityBeforeBySlot.set(
      dir,
      await captureStoreStabilityStamp(dir, convId, fsOps, childIdsBySlot.get(dir))
    )
  }
  const srcFingerprint = await captureStoreContentFingerprint(
    primarySlotDir,
    convId,
    fsOps,
    slotChildIds
  )
  for (const extraDir of extraRetireSlotDirs.map((dir) => resolve(dir))) {
    if (extraDir === primarySlotDir) {
      continue
    }
    const extraFp = await captureStoreContentFingerprint(
      extraDir,
      convId,
      fsOps,
      childIdsBySlot.get(extraDir)
    )
    if (!contentFingerprintsEqual(extraFp, srcFingerprint)) {
      throw new Error(
        `Duplicate slot ${extraDir} diverged from ${primarySlotDir} during export for ${convId}; retry after stopping writers.`
      )
    }
  }
  const canonStabilityBefore =
    mode === 'handoff-identical'
      ? await captureStoreStabilityStamp(resolvedCanonicalDir, convId, fsOps, allChildIds)
      : null

  const journalsRoot = join(resolvedCanonicalDir, EXPORT_JOURNALS_DIR)
  await fsOps.mkdir(journalsRoot, { recursive: true, mode: 0o700 })
  const txTag = `${convId}-${process.pid}-${randomUUID()}`
  const txDir = join(journalsRoot, txTag)
  const stagedRoot = join(txDir, 'staged')
  const backupRoot = join(txDir, 'backup')
  const journalPath = join(txDir, 'journal.json')

  let journal = null
  let phase = 'init'
  let brainCopied = false
  let annotationCopied = false
  const stagedChildIds = []

  try {
    await fsOps.mkdir(txDir, { recursive: true, mode: 0o700 })

    if (mode === 'publish') {
      await fsOps.mkdir(stagedRoot, { recursive: true, mode: 0o700 })
      await fsOps.mkdir(backupRoot, { recursive: true, mode: 0o700 })

      const stagedFiles = new Map()
      for (const sfx of DB_SUFFIXES) {
        const src = join(primarySlotDir, 'conversations', `${convId}.db${sfx}`)
        const dst = join(stagedRoot, 'conversations', `${convId}.db${sfx}`)
        const copied = await copyFilePreserve(src, dst, platform, fsOps)
        if (!copied && sfx === '') {
          throw new Error(`Missing source conversation database: ${src}`)
        }
        if (copied) {
          stagedFiles.set(`db:${sfx}`, dst)
        }
      }
      annotationCopied = await copyFilePreserve(
        join(primarySlotDir, 'annotations', `${convId}.pbtxt`),
        join(stagedRoot, 'annotations', `${convId}.pbtxt`),
        platform,
        fsOps
      )
      brainCopied = await copyTreeStrict(
        join(primarySlotDir, 'brain', convId),
        join(stagedRoot, 'brain', convId),
        platform,
        fsOps
      )
      for (const childId of slotChildIds) {
        if (
          await copyTreeStrict(
            join(primarySlotDir, 'brain', childId),
            join(stagedRoot, 'brain', childId),
            platform,
            fsOps
          )
        ) {
          stagedChildIds.push(childId)
        }
      }

      await verifyAllSlotsStable(
        allRetireSlotDirs,
        convId,
        childIdsBySlot,
        srcStabilityBeforeBySlot,
        fsOps
      )
      await validateSqliteDatabase(stagedRoot, convId, fsOps)

      const targets = await recordPriorCanonicalTargets({
        canonicalDir: resolvedCanonicalDir,
        convId,
        backupRoot,
        stagedRoot,
        stagedFiles,
        annotationCopied,
        brainCopied,
        allChildIds,
        stagedChildIds,
        platform,
        fsOps
      })

      journal = {
        version: 1,
        phase: 'prepared',
        mode,
        wasOverwrite,
        conversationId: convId,
        slotDir: primarySlotDir,
        canonicalDir: resolvedCanonicalDir,
        createdAt: new Date().toISOString(),
        targets
      }
      await writeJsonAtomic(journalPath, journal, fsOps)
      phase = 'prepared'

      const committingJournal = { ...journal, phase: 'committing' }
      await writeJsonAtomic(journalPath, committingJournal, fsOps)
      journal = committingJournal
      phase = 'committing'

      for (const target of journal.targets) {
        if (target.stagedPath === null) {
          await fsOps.rm(target.destPath, { recursive: true, force: true })
        } else if (target.kind === 'file') {
          await replaceFileFromCopy(target.stagedPath, target.destPath, platform, fsOps)
        } else {
          await replaceTreeFromCopy(target.stagedPath, target.destPath, platform, fsOps)
        }
      }

      await validateSqliteDatabase(resolvedCanonicalDir, convId, fsOps)
      const publishedFingerprint = await captureStoreContentFingerprint(
        resolvedCanonicalDir,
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
    } else if (mode === 'handoff-identical') {
      await validateSqliteDatabase(resolvedCanonicalDir, convId, fsOps)
      const canonFingerprint = await captureStoreContentFingerprint(
        resolvedCanonicalDir,
        convId,
        fsOps,
        allChildIds
      )
      if (!contentFingerprintsEqual(canonFingerprint, srcFingerprint)) {
        const diffs = describeFingerprintDiff(canonFingerprint, srcFingerprint)
        throw new Error(
          `Canonical store ${resolvedCanonicalDir} no longer matches slot for ${convId} (${diffs.join(', ')}); retry.`
        )
      }
      await verifyAllSlotsStable(
        allRetireSlotDirs,
        convId,
        childIdsBySlot,
        srcStabilityBeforeBySlot,
        fsOps
      )
      const canonStabilityAfter = await captureStoreStabilityStamp(
        resolvedCanonicalDir,
        convId,
        fsOps,
        allChildIds
      )
      if (canonStabilityAfter !== canonStabilityBefore) {
        throw new Error(
          `Canonical store ${resolvedCanonicalDir} changed during handoff for ${convId}; stop writers and retry.`
        )
      }
      journal = {
        version: 1,
        phase: 'prepared',
        mode,
        wasOverwrite: false,
        conversationId: convId,
        slotDir: primarySlotDir,
        canonicalDir: resolvedCanonicalDir,
        createdAt: new Date().toISOString(),
        targets: []
      }
      await writeJsonAtomic(journalPath, journal, fsOps)
      phase = 'prepared'
    } else {
      throw new Error(`Unsupported export transaction mode: ${String(mode)}`)
    }

    // Durable transition into forward-completable retirement: canonical is verified on disk and will NEVER be rolled back past this point.
    const handedOffAt = new Date().toISOString()
    const retireSlots = allRetireSlotDirs.map((dir, index) => ({
      slotDir: dir,
      retiredArchiveDir: join(
        dir,
        RETIRED_HANDOFFS_DIR,
        `${convId}-${Date.now()}-${randomUUID().slice(0, 8)}${index > 0 ? `-${index}` : ''}`
      ),
      handoffPath: join(dir, DOWNGRADE_HANDOFFS_DIR, `${convId}.json`),
      childBrainIds: childIdsBySlot.get(dir) ?? []
    }))
    const retiringJournal = {
      ...journal,
      phase: 'canonical-published-retiring',
      mode,
      wasOverwrite,
      handedOffAt,
      expectedFingerprint: srcFingerprint,
      childBrainIds: slotChildIds,
      brainCopied,
      childBrainCount: stagedChildIds.length,
      annotationCopied,
      retireSlots
    }
    await writeJsonAtomic(journalPath, retiringJournal, fsOps)
    journal = retiringJournal
    phase = 'canonical-published-retiring'

    return await completeCanonicalPublishedRetirement(txDir, journalPath, journal, fsOps, {
      skipCanonicalReverify: true
    })
  } catch (error) {
    if (phase === 'committing' && journal) {
      try {
        await rollbackExportTransaction(txDir, journal, platform, fsOps)
      } catch (rollbackError) {
        throw new Error(
          `Canonical export failed (${error instanceof Error ? error.message : String(error)}) AND rollback failed (${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)})`,
          { cause: error }
        )
      }
    } else if (phase !== 'canonical-published-retiring') {
      await fsOps.rm(txDir, { recursive: true, force: true }).catch(() => undefined)
    }
    throw error
  }
}
