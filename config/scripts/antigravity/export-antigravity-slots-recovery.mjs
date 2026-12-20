// Home discovery, forward-completable post-publish retirement, journal inspection, and consistency auditing.

import { randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import {
  DB_SUFFIXES,
  DOWNGRADE_HANDOFFS_DIR,
  EXPORT_JOURNALS_DIR,
  captureStoreContentFingerprint,
  compareCodePoint,
  contentFingerprintsEqual,
  describeFingerprintDiff,
  findActiveSlotArtifacts,
  fingerprintTreeStrict,
  hasCode,
  hashFileSha256,
  isSafeConversationId,
  isTemporarySlotFolderName,
  readDowngradeHandoffStrict,
  readSlotOriginStrict,
  statSafe,
  validateSqliteDatabase
} from './export-antigravity-slots-fingerprint.mjs'

export async function writeJsonAtomic(filePath, payload, fsOps) {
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

/** Idempotently retires remaining active slot files for one conversation into `retiredDir`. */
export async function retireExportedSlotFiles(slotDir, convId, retiredDir, fsOps, childIds = []) {
  await fsOps.mkdir(retiredDir, { recursive: true, mode: 0o700 })
  const moveIfPresent = async (src, rel) => {
    const st = await statSafe(fsOps.lstat(src))
    if (!st || st.isSymbolicLink()) {
      return
    }
    const dst = join(retiredDir, rel)
    await fsOps.mkdir(dirname(dst), { recursive: true, mode: 0o700 })
    const dstSt = await statSafe(fsOps.lstat(dst))
    if (!dstSt) {
      await fsOps.rename(src, dst)
      return
    }
    if (st.isFile() && dstSt.isFile()) {
      const [srcHash, dstHash] = await Promise.all([
        hashFileSha256(src, fsOps),
        hashFileSha256(dst, fsOps)
      ])
      if (srcHash && srcHash === dstHash) {
        await fsOps.rm(src, { force: true })
        return
      }
      await fsOps.rename(src, `${dst}.extra-${process.pid}-${randomUUID().slice(0, 8)}`)
      return
    }
    if (st.isDirectory() && dstSt.isDirectory()) {
      const [srcSnap, dstSnap] = await Promise.all([
        fingerprintTreeStrict(src, fsOps),
        fingerprintTreeStrict(dst, fsOps)
      ])
      if (srcSnap !== null && srcSnap === dstSnap) {
        await fsOps.rm(src, { recursive: true, force: true })
        return
      }
      await fsOps.rename(src, `${dst}-extra-${process.pid}-${randomUUID().slice(0, 8)}`)
      return
    }
    await fsOps.rename(src, `${dst}.extra-${process.pid}-${randomUUID().slice(0, 8)}`)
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
  for (const childId of childIds) {
    await moveIfPresent(join(slotDir, 'brain', childId), join('brain', childId))
  }
}

/** Completes a durable `canonical-published-retiring` journal forward-idempotently without rolling back canonical. */
export async function completeCanonicalPublishedRetirement(
  txDir,
  journalPath,
  journal,
  fsOps,
  { skipCanonicalReverify = false } = {}
) {
  const convId = journal.conversationId
  const canonicalDir = resolve(journal.canonicalDir)
  const retireSlots = Array.isArray(journal.retireSlots) ? journal.retireSlots : []
  if (
    !isSafeConversationId(convId) ||
    !canonicalDir ||
    !journal.expectedFingerprint ||
    retireSlots.length === 0
  ) {
    throw new Error(`Invalid canonical-published-retiring journal schema at ${journalPath}`)
  }
  const childIds = Array.isArray(journal.childBrainIds)
    ? journal.childBrainIds
    : Object.keys(journal.expectedFingerprint.childBrainSnaps ?? {})

  if (skipCanonicalReverify) {
    const canonDbStat = await statSafe(
      fsOps.lstat(join(canonicalDir, 'conversations', `${convId}.db`))
    )
    if (!canonDbStat || canonDbStat.isSymbolicLink() || !canonDbStat.isFile()) {
      throw new Error(`Canonical DB missing before retirement completion for ${convId}`)
    }
  } else {
    await validateSqliteDatabase(canonicalDir, convId, fsOps)
    const publishedFingerprint = await captureStoreContentFingerprint(
      canonicalDir,
      convId,
      fsOps,
      childIds
    )
    if (!contentFingerprintsEqual(publishedFingerprint, journal.expectedFingerprint)) {
      const diffs = describeFingerprintDiff(publishedFingerprint, journal.expectedFingerprint)
      throw new Error(
        `Cannot complete retirement for ${convId}: canonical store ${canonicalDir} no longer matches published fingerprint (${diffs.join(', ')})`
      )
    }
  }

  const handedOffAt = journal.handedOffAt ?? journal.createdAt ?? new Date().toISOString()
  for (const entry of retireSlots) {
    const slotDir = resolve(entry.slotDir)
    const retiredArchiveDir = resolve(entry.retiredArchiveDir)
    const handoffPath = resolve(entry.handoffPath)
    const slotChildIds = Array.isArray(entry.childBrainIds) ? entry.childBrainIds : childIds
    const handoffManifest = {
      version: 1,
      state: 'handed-off-to-canonical',
      conversationId: convId,
      canonicalAppDataDir: canonicalDir,
      slotDir,
      handedOffAt,
      retiredArchiveDir,
      exportedFingerprint: journal.expectedFingerprint
    }
    await writeJsonAtomic(handoffPath, handoffManifest, fsOps)
    await retireExportedSlotFiles(slotDir, convId, retiredArchiveDir, fsOps, slotChildIds)

    const remaining = await findActiveSlotArtifacts(slotDir, convId, fsOps, slotChildIds)
    if (remaining.length > 0) {
      throw new Error(
        `Incomplete slot retirement for ${convId} in ${slotDir}; active artifacts remain: ${remaining.join(', ')}`
      )
    }
    const verifiedHandoff = await readDowngradeHandoffStrict(handoffPath, convId, fsOps)
    if (
      verifiedHandoff.canonicalAppDataDir !== canonicalDir ||
      !contentFingerprintsEqual(verifiedHandoff.exportedFingerprint, journal.expectedFingerprint)
    ) {
      throw new Error(`Handoff verification mismatch for ${convId} at ${handoffPath}`)
    }
  }

  const committedJournal = { ...journal, phase: 'committed' }
  await writeJsonAtomic(journalPath, committedJournal, fsOps)
  await fsOps.rm(txDir, { recursive: true, force: true })

  return {
    conversationId: convId,
    slotDir: resolve(journal.slotDir ?? retireSlots[0].slotDir),
    canonicalDir,
    mode: journal.mode === 'handoff-identical' ? 'handoff-identical' : 'publish',
    wasOverwrite: Boolean(journal.wasOverwrite),
    brainCopied: Boolean(journal.brainCopied),
    childBrainCount: Number(journal.childBrainCount ?? 0),
    annotationCopied: Boolean(journal.annotationCopied),
    handoffPath: resolve(retireSlots[0].handoffPath),
    retiredArchiveDir: resolve(retireSlots[0].retiredArchiveDir),
    retiredSlotDirs: retireSlots.map((entry) => resolve(entry.slotDir)),
    handoffPaths: retireSlots.map((entry) => resolve(entry.handoffPath)),
    exportedFingerprint: journal.expectedFingerprint
  }
}

/** Discovers all relevant canonical homes from slot origins, downgrade handoffs, and explicit roots BEFORE scanning active DBs. */
export async function discoverRelevantCanonicalHomes({
  slotRoots,
  explicitCanonicalDir = null,
  extraCanonicalDirs = [],
  allowMissingSlotRoots = false,
  fsOps
}) {
  const homes = new Set()
  if (explicitCanonicalDir) {
    homes.add(resolve(explicitCanonicalDir))
  }
  for (const extraDir of extraCanonicalDirs) {
    const resolvedExtra = resolve(extraDir)
    const st = await statSafe(fsOps.lstat(resolvedExtra))
    if (st && !st.isSymbolicLink() && st.isDirectory()) {
      homes.add(resolvedExtra)
    }
  }

  for (const root of slotRoots) {
    let slotEntries
    try {
      slotEntries = await fsOps.readdir(root, { withFileTypes: true })
    } catch (error) {
      if (allowMissingSlotRoots && hasCode(error, 'ENOENT', 'ENOTDIR')) {
        continue
      }
      throw new Error(
        `Cannot read Antigravity slot root ${root}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      )
    }
    for (const slotEntry of slotEntries) {
      if (!slotEntry.isDirectory() || isTemporarySlotFolderName(slotEntry.name)) {
        continue
      }
      const slotDir = join(root, slotEntry.name)
      if (explicitCanonicalDir && resolve(slotDir) === explicitCanonicalDir) {
        continue
      }
      const origin = await readSlotOriginStrict(slotDir, fsOps)
      if (origin) {
        homes.add(origin.canonicalAppDataDir)
      }
      const handoffsDir = join(slotDir, DOWNGRADE_HANDOFFS_DIR)
      const handoffEntries = await fsOps
        .readdir(handoffsDir, { withFileTypes: true })
        .catch((error) => (hasCode(error, 'ENOENT', 'ENOTDIR') ? [] : Promise.reject(error)))
      for (const entry of handoffEntries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) {
          continue
        }
        const filePath = join(handoffsDir, entry.name)
        try {
          const parsed = await readDowngradeHandoffStrict(filePath, null, fsOps)
          homes.add(parsed.canonicalAppDataDir)
        } catch {
          // Malformed handoffs are reported explicitly by auditPostRunConsistency without blocking recovery of other homes.
        }
      }
    }
  }

  return [...homes].sort(compareCodePoint)
}

/** Read-only inspection for unfinished or corrupt export journals in one canonical home. */
export async function inspectUnfinishedExportJournals(canonicalDir, fsOps) {
  const resolvedHome = resolve(canonicalDir)
  const journalsRoot = join(resolvedHome, EXPORT_JOURNALS_DIR)
  const entries = (
    await fsOps
      .readdir(journalsRoot, { withFileTypes: true })
      .catch((error) => (hasCode(error, 'ENOENT', 'ENOTDIR') ? [] : Promise.reject(error)))
  ).sort((a, b) => compareCodePoint(a.name, b.name))

  const unfinished = []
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
      continue
    }
    let journal
    try {
      journal = JSON.parse(raw)
    } catch {
      unfinished.push({
        txDir,
        canonicalDir: resolvedHome,
        conversationId: null,
        slotDir: null,
        phase: 'corrupt'
      })
      continue
    }
    if (
      journal.phase === 'committing' ||
      journal.phase === 'canonical-published-retiring' ||
      (journal.phase !== 'prepared' && journal.phase !== 'committed')
    ) {
      unfinished.push({
        txDir,
        canonicalDir: resolvedHome,
        conversationId: typeof journal.conversationId === 'string' ? journal.conversationId : null,
        slotDir: typeof journal.slotDir === 'string' ? resolve(journal.slotDir) : null,
        phase: String(journal.phase)
      })
    }
  }
  return unfinished
}

/** Verifies no unfinished journals remain and every handoff manifest has a valid canonical copy and consistent slot state. */
export async function auditPostRunConsistency({
  slotRoots,
  discoveredHomes,
  explicitCanonicalDir = null,
  allowMissingSlotRoots = false,
  filterIds = null,
  dryRun = false,
  plannedConvIds = new Set(),
  existingErrorConvIds = new Set(),
  fsOps
}) {
  const errors = []
  const items = []

  for (const homeDir of [...new Set(discoveredHomes)].sort(compareCodePoint)) {
    const unfinished = await inspectUnfinishedExportJournals(homeDir, fsOps)
    for (const entry of unfinished) {
      const idNote = entry.conversationId ? ` for ${entry.conversationId}` : ''
      errors.push(
        `Unfinished export journal (${entry.phase}) remains in ${entry.canonicalDir}${idNote} (${entry.txDir}); re-run without --dry-run to recover before downgrading.`
      )
      items.push({
        conversationId: entry.conversationId ?? 'unknown',
        ...(entry.slotDir ? { slotDir: entry.slotDir } : {}),
        canonicalDir: entry.canonicalDir,
        status: 'error-unfinished-journal',
        phase: entry.phase
      })
    }
  }

  for (const root of slotRoots) {
    const slotEntries = await fsOps
      .readdir(root, { withFileTypes: true })
      .catch((error) =>
        allowMissingSlotRoots && hasCode(error, 'ENOENT', 'ENOTDIR') ? [] : Promise.reject(error)
      )
    for (const slotEntry of slotEntries) {
      if (!slotEntry.isDirectory() || isTemporarySlotFolderName(slotEntry.name)) {
        continue
      }
      const slotDir = resolve(join(root, slotEntry.name))
      if (explicitCanonicalDir && slotDir === explicitCanonicalDir) {
        continue
      }
      const handoffsDir = join(slotDir, DOWNGRADE_HANDOFFS_DIR)
      const handoffEntries = (
        await fsOps
          .readdir(handoffsDir, { withFileTypes: true })
          .catch((error) => (hasCode(error, 'ENOENT', 'ENOTDIR') ? [] : Promise.reject(error)))
      ).sort((a, b) => compareCodePoint(a.name, b.name))

      for (const entry of handoffEntries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) {
          continue
        }
        const convId = entry.name.slice(0, -5)
        if (filterIds && !filterIds.has(convId)) {
          continue
        }
        const filePath = join(handoffsDir, entry.name)
        let handoff
        try {
          handoff = await readDowngradeHandoffStrict(filePath, convId, fsOps)
        } catch (error) {
          errors.push(
            `Malformed downgrade handoff manifest for ${convId} in ${slotDir}: ${error instanceof Error ? error.message : String(error)}`
          )
          items.push({
            conversationId: convId,
            slotDir,
            status: 'error-inconsistent-handoff'
          })
          continue
        }

        const canonDbPath = join(handoff.canonicalAppDataDir, 'conversations', `${convId}.db`)
        const canonDbStat = await statSafe(fsOps.lstat(canonDbPath))
        if (
          !canonDbStat ||
          canonDbStat.isSymbolicLink() ||
          !canonDbStat.isFile() ||
          canonDbStat.size === 0
        ) {
          errors.push(
            `Inconsistent downgrade handoff for ${convId} in ${slotDir}: canonical DB is missing or empty at ${handoff.canonicalAppDataDir}`
          )
          items.push({
            conversationId: convId,
            slotDir,
            canonicalDir: handoff.canonicalAppDataDir,
            status: 'error-inconsistent-handoff'
          })
          continue
        }

        if (!dryRun) {
          try {
            await validateSqliteDatabase(handoff.canonicalAppDataDir, convId, fsOps)
          } catch (error) {
            errors.push(
              `Inconsistent downgrade handoff for ${convId} in ${slotDir}: canonical DB failed SQLite validation (${error instanceof Error ? error.message : String(error)})`
            )
            items.push({
              conversationId: convId,
              slotDir,
              canonicalDir: handoff.canonicalAppDataDir,
              status: 'error-inconsistent-handoff'
            })
            continue
          }
        }

        const childIds = Object.keys(handoff.exportedFingerprint.childBrainSnaps)
        const remaining = await findActiveSlotArtifacts(slotDir, convId, fsOps, childIds)
        if (remaining.length > 0) {
          const activeDbPath = join(slotDir, 'conversations', `${convId}.db`)
          const activeDbPresent = Boolean(await statSafe(fsOps.lstat(activeDbPath)))
          if (dryRun && activeDbPresent && plannedConvIds.has(convId)) {
            continue
          }
          if (!existingErrorConvIds.has(convId)) {
            errors.push(
              `Inconsistent downgrade handoff for ${convId} in ${slotDir}: handoff manifest exists while unretired active slot artifacts remain (${remaining.join(', ')})`
            )
            items.push({
              conversationId: convId,
              slotDir,
              canonicalDir: handoff.canonicalAppDataDir,
              status: 'error-inconsistent-handoff'
            })
          }
        }
      }
    }
  }

  return { errors, items }
}
