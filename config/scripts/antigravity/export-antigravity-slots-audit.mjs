// Home discovery, requested `--id` already-handed-off recognition, and post-run consistency auditing.

import { join, resolve } from 'node:path'
import {
  DOWNGRADE_HANDOFFS_DIR,
  checkSlotCopyInProgressEligibility,
  compareCodePoint,
  findActiveSlotArtifacts,
  hasCode,
  isTemporarySlotFolderName,
  readSlotOriginStrict,
  sameResolvedPath,
  statSafe,
  validateSqliteDatabase
} from './export-antigravity-slots-fingerprint.mjs'
import { readDowngradeHandoffStrict } from './export-antigravity-slots-handoff.mjs'
import { inspectUnfinishedExportJournals } from './export-antigravity-slots-recovery.mjs'

async function collectSlotDirs(
  slotRoots,
  explicitCanonicalDir,
  allowMissingSlotRoots,
  fsOps,
  platform
) {
  const slotDirs = []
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
    for (const slotEntry of slotEntries.sort((a, b) => compareCodePoint(a.name, b.name))) {
      if (!slotEntry.isDirectory() || isTemporarySlotFolderName(slotEntry.name)) {
        continue
      }
      const slotDir = resolve(join(root, slotEntry.name))
      if (explicitCanonicalDir && sameResolvedPath(slotDir, explicitCanonicalDir, platform)) {
        continue
      }
      slotDirs.push(slotDir)
    }
  }
  return slotDirs
}

/** Discovers all relevant canonical homes from slot origins, downgrade handoffs, and explicit roots BEFORE scanning active DBs. */
export async function discoverRelevantCanonicalHomes({
  slotRoots,
  explicitCanonicalDir = null,
  extraCanonicalDirs = [],
  allowMissingSlotRoots = false,
  platform = process.platform,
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

  const slotDirs = await collectSlotDirs(
    slotRoots,
    explicitCanonicalDir,
    allowMissingSlotRoots,
    fsOps,
    platform
  )
  for (const slotDir of slotDirs) {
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
        const parsed = await readDowngradeHandoffStrict(filePath, null, fsOps, platform)
        homes.add(parsed.canonicalAppDataDir)
      } catch {
        // Malformed handoffs are reported explicitly by auditPostRunConsistency without blocking recovery of other homes.
      }
    }
  }

  return [...homes].sort(compareCodePoint)
}

async function isCanonicalDbValid(canonicalDir, convId, { validateSqlite, fsOps }) {
  const canonDbPath = join(canonicalDir, 'conversations', `${convId}.db`)
  const canonDbStat = await statSafe(fsOps.lstat(canonDbPath))
  if (
    !canonDbStat ||
    canonDbStat.isSymbolicLink() ||
    !canonDbStat.isFile() ||
    canonDbStat.size === 0
  ) {
    return { ok: false, reason: `canonical DB is missing or empty at ${canonicalDir}` }
  }
  if (validateSqlite) {
    try {
      await validateSqliteDatabase(canonicalDir, convId, fsOps)
    } catch (error) {
      return {
        ok: false,
        reason: `canonical DB failed SQLite validation (${error instanceof Error ? error.message : String(error)})`
      }
    }
  }
  return { ok: true }
}

/** Verifies a sibling handoff marked `superseded-by-sibling` without relaxing standalone canonical checks. */
async function verifySupersededSiblingHandoff(
  handoff,
  slotDir,
  convId,
  { dryRun, fsOps, platform }
) {
  const childIds = Object.keys(handoff.exportedFingerprint.childBrainSnaps)
  const remaining = await findActiveSlotArtifacts(slotDir, convId, fsOps, childIds)
  if (remaining.length > 0) {
    return {
      ok: false,
      reason: `superseded handoff still has unretired active slot artifacts (${remaining.join(', ')})`
    }
  }
  const consumerDir = resolve(handoff.consumedBySlotDir)
  const consumerStat = await statSafe(fsOps.lstat(consumerDir))
  if (!consumerStat) {
    return { ok: true }
  }
  if (consumerStat.isSymbolicLink() || !consumerStat.isDirectory()) {
    return { ok: false, reason: `consuming sibling slot ${consumerDir} is not a directory` }
  }
  const consumerDb = await statSafe(fsOps.lstat(join(consumerDir, 'conversations', `${convId}.db`)))
  if (consumerDb && !consumerDb.isSymbolicLink() && consumerDb.isFile() && consumerDb.size > 0) {
    return { ok: true }
  }
  const consumerHandoffPath = join(consumerDir, DOWNGRADE_HANDOFFS_DIR, `${convId}.json`)
  const consumerHandoffStat = await statSafe(fsOps.lstat(consumerHandoffPath))
  if (
    consumerHandoffStat &&
    !consumerHandoffStat.isSymbolicLink() &&
    consumerHandoffStat.isFile()
  ) {
    try {
      const consumerHandoff = await readDowngradeHandoffStrict(
        consumerHandoffPath,
        convId,
        fsOps,
        platform
      )
      if (consumerHandoff.state === 'superseded-by-sibling') {
        return { ok: true }
      }
      const canonCheck = await isCanonicalDbValid(consumerHandoff.canonicalAppDataDir, convId, {
        validateSqlite: !dryRun,
        fsOps
      })
      if (canonCheck.ok) {
        return { ok: true }
      }
      return {
        ok: false,
        reason: `consuming sibling ${consumerDir} handoff is inconsistent: ${canonCheck.reason}`
      }
    } catch (error) {
      return {
        ok: false,
        reason: `consuming sibling ${consumerDir} has malformed handoff (${error instanceof Error ? error.message : String(error)})`
      }
    }
  }
  return {
    ok: false,
    reason: `consuming sibling slot ${consumerDir} has neither an active conversation DB nor a valid downgrade handoff for ${convId}`
  }
}

/** Recognizes requested `--id`s that were already handed off cleanly in active scope (with full SQLite + consistency verification). */
export async function resolveAlreadyHandedOffIds({
  missingIds,
  slotRoots,
  explicitCanonicalDir = null,
  overrideOrigin = false,
  allowMissingSlotRoots = false,
  blockedJournalConvKeys = new Set(),
  reportedHandoffPaths = new Set(),
  discoveredHomes,
  foundFilterIds,
  existingErrorConvIds,
  errors,
  items,
  platform = process.platform,
  fsOps
}) {
  if (missingIds.length === 0) {
    return 0
  }
  const slotDirs = await collectSlotDirs(
    slotRoots,
    explicitCanonicalDir,
    allowMissingSlotRoots,
    fsOps,
    platform
  )
  let alreadyHandedOff = 0

  for (const convId of missingIds) {
    const rawMatches = []
    for (const slotDir of slotDirs) {
      const origin = await readSlotOriginStrict(slotDir, fsOps).catch(() => null)
      if (origin?.temporaryCopySlot) {
        continue
      }
      const filePath = join(slotDir, DOWNGRADE_HANDOFFS_DIR, `${convId}.json`)
      const st = await statSafe(fsOps.lstat(filePath))
      if (st && !st.isSymbolicLink() && st.isFile()) {
        rawMatches.push({ slotDir, filePath })
      }
    }
    if (rawMatches.length === 0) {
      continue
    }

    const activeHandoffs = []
    let hadError = false
    for (const match of rawMatches) {
      const copyEligibility = await checkSlotCopyInProgressEligibility(match.slotDir, fsOps)
      if (!copyEligibility.eligible) {
        errors.push(
          `Slot ${match.slotDir} (conversation ${convId}) has an unfinished copy/fork marker alongside a downgrade handoff; refusing already-handed-off recognition.`
        )
        items.push({
          conversationId: convId,
          slotDir: match.slotDir,
          status: 'blocked-copy-in-progress',
          reason: copyEligibility.reason,
          copySourceConversationId: copyEligibility.sourceConversationId
        })
        reportedHandoffPaths.add(resolve(match.filePath))
        foundFilterIds.add(convId)
        existingErrorConvIds.add(convId)
        hadError = true
        break
      }
      let handoff
      try {
        handoff = await readDowngradeHandoffStrict(match.filePath, convId, fsOps, platform)
      } catch (error) {
        errors.push(
          `Malformed downgrade handoff manifest for ${convId} in ${match.slotDir}: ${error instanceof Error ? error.message : String(error)}`
        )
        items.push({
          conversationId: convId,
          slotDir: match.slotDir,
          status: 'error-inconsistent-handoff'
        })
        reportedHandoffPaths.add(resolve(match.filePath))
        foundFilterIds.add(convId)
        existingErrorConvIds.add(convId)
        hadError = true
        break
      }
      if (handoff.state === 'handed-off-to-canonical') {
        activeHandoffs.push({ ...match, handoff })
      }
    }
    if (hadError || activeHandoffs.length === 0) {
      continue
    }

    const targetCanonicalDir = activeHandoffs[0].handoff.canonicalAppDataDir
    const sameTarget = activeHandoffs.every((entry) =>
      sameResolvedPath(entry.handoff.canonicalAppDataDir, targetCanonicalDir, platform)
    )
    if (!sameTarget) {
      errors.push(
        `Inconsistent downgrade handoffs for ${convId}: multiple slots point to different canonical homes`
      )
      items.push({
        conversationId: convId,
        slotDir: activeHandoffs[0].slotDir,
        status: 'error-inconsistent-handoff'
      })
      for (const entry of activeHandoffs) {
        reportedHandoffPaths.add(resolve(entry.filePath))
      }
      foundFilterIds.add(convId)
      existingErrorConvIds.add(convId)
      continue
    }

    if (
      explicitCanonicalDir &&
      !sameResolvedPath(targetCanonicalDir, explicitCanonicalDir, platform)
    ) {
      if (overrideOrigin) {
        errors.push(
          `Conversation ${convId} was already handed off to ${targetCanonicalDir} and has no active slot source; refusing --override-origin reroute to different canonical directory ${String(explicitCanonicalDir)} (existing canonical files are not moved automatically).`
        )
        items.push({
          conversationId: convId,
          slotDir: activeHandoffs[0].slotDir,
          canonicalDir: targetCanonicalDir,
          requestedCanonicalDir: resolve(explicitCanonicalDir),
          status: 'error-already-handed-off-different-target'
        })
      } else {
        errors.push(
          `Origin mismatch for already-handed-off ${convId}: already handed off to ${targetCanonicalDir}, refusing different --canonical-dir ${String(explicitCanonicalDir)} (cannot reroute an already-handed-off conversation without an active slot source)`
        )
        items.push({
          conversationId: convId,
          slotDir: activeHandoffs[0].slotDir,
          canonicalDir: targetCanonicalDir,
          requestedCanonicalDir: resolve(explicitCanonicalDir),
          status: 'error-origin-mismatch'
        })
      }
      for (const entry of activeHandoffs) {
        reportedHandoffPaths.add(resolve(entry.filePath))
      }
      foundFilterIds.add(convId)
      existingErrorConvIds.add(convId)
      continue
    }

    const journalKey = `${platform === 'win32' ? resolve(targetCanonicalDir).toLowerCase() : resolve(targetCanonicalDir)}\0${convId}`
    const unfinishedForConv = (
      await inspectUnfinishedExportJournals(targetCanonicalDir, fsOps)
    ).filter((entry) => entry.conversationId === convId)
    if (blockedJournalConvKeys.has(journalKey) || unfinishedForConv.length > 0) {
      foundFilterIds.add(convId)
      existingErrorConvIds.add(convId)
      continue
    }

    let artifactsRemain = false
    for (const entry of activeHandoffs) {
      const childIds = Object.keys(entry.handoff.exportedFingerprint.childBrainSnaps)
      const remaining = await findActiveSlotArtifacts(entry.slotDir, convId, fsOps, childIds)
      if (remaining.length > 0) {
        errors.push(
          `Inconsistent downgrade handoff for ${convId} in ${entry.slotDir}: handoff manifest exists while unretired active slot artifacts remain (${remaining.join(', ')})`
        )
        items.push({
          conversationId: convId,
          slotDir: entry.slotDir,
          canonicalDir: targetCanonicalDir,
          status: 'error-inconsistent-handoff'
        })
        reportedHandoffPaths.add(resolve(entry.filePath))
        foundFilterIds.add(convId)
        existingErrorConvIds.add(convId)
        artifactsRemain = true
      }
    }
    if (artifactsRemain) {
      continue
    }

    const canonCheck = await isCanonicalDbValid(targetCanonicalDir, convId, {
      validateSqlite: true,
      fsOps
    })
    if (!canonCheck.ok) {
      errors.push(
        `Inconsistent downgrade handoff for ${convId} in ${activeHandoffs[0].slotDir}: ${canonCheck.reason}`
      )
      items.push({
        conversationId: convId,
        slotDir: activeHandoffs[0].slotDir,
        canonicalDir: targetCanonicalDir,
        status: 'error-inconsistent-handoff'
      })
      for (const entry of activeHandoffs) {
        reportedHandoffPaths.add(resolve(entry.filePath))
      }
      foundFilterIds.add(convId)
      existingErrorConvIds.add(convId)
      continue
    }

    const primary =
      activeHandoffs.find(
        (entry) =>
          entry.handoff.primarySlotDir &&
          sameResolvedPath(entry.slotDir, entry.handoff.primarySlotDir, platform)
      ) ?? activeHandoffs[0]
    foundFilterIds.add(convId)
    discoveredHomes.add(targetCanonicalDir)
    alreadyHandedOff += 1
    items.push({
      conversationId: convId,
      slotDir: primary.slotDir,
      canonicalDir: targetCanonicalDir,
      status: 'already-handed-off',
      handoffPath: primary.filePath,
      retiredArchiveDir: primary.handoff.retiredArchiveDir,
      ...(activeHandoffs.length > 1
        ? {
            retiredSlotDirs: activeHandoffs.map((entry) => entry.slotDir),
            handoffPaths: activeHandoffs.map((entry) => entry.filePath)
          }
        : {})
    })
  }

  return alreadyHandedOff
}

/** Verifies no unfinished journals remain and every handoff manifest has a valid canonical copy (or verified sibling consumer) and consistent slot state. */
export async function auditPostRunConsistency({
  slotRoots,
  discoveredHomes,
  explicitCanonicalDir = null,
  allowMissingSlotRoots = false,
  filterIds = null,
  dryRun = false,
  plannedConvIds = new Set(),
  existingErrorConvIds = new Set(),
  reportedJournalDirs = new Set(),
  supersededJournalDirs = new Set(),
  reportedHandoffPaths = new Set(),
  platform = process.platform,
  fsOps
}) {
  const errors = []
  const items = []

  for (const homeDir of [...new Set(discoveredHomes)].sort(compareCodePoint)) {
    const unfinished = await inspectUnfinishedExportJournals(homeDir, fsOps)
    for (const entry of unfinished) {
      const resolvedTxDir = resolve(entry.txDir)
      if (reportedJournalDirs.has(resolvedTxDir) || supersededJournalDirs.has(resolvedTxDir)) {
        continue
      }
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

  const slotDirs = await collectSlotDirs(
    slotRoots,
    explicitCanonicalDir,
    allowMissingSlotRoots,
    fsOps,
    platform
  )
  for (const slotDir of slotDirs) {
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
      const filePath = resolve(join(handoffsDir, entry.name))
      if (reportedHandoffPaths.has(filePath)) {
        continue
      }
      let handoff
      try {
        handoff = await readDowngradeHandoffStrict(filePath, convId, fsOps, platform)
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

      if (handoff.state === 'superseded-by-sibling') {
        const siblingCheck = await verifySupersededSiblingHandoff(handoff, slotDir, convId, {
          dryRun,
          fsOps,
          platform
        })
        if (!siblingCheck.ok) {
          errors.push(
            `Inconsistent superseded downgrade handoff for ${convId} in ${slotDir}: ${siblingCheck.reason}`
          )
          items.push({
            conversationId: convId,
            slotDir,
            canonicalDir: handoff.canonicalAppDataDir,
            status: 'error-inconsistent-handoff'
          })
        }
        continue
      }

      const canonCheck = await isCanonicalDbValid(handoff.canonicalAppDataDir, convId, {
        validateSqlite: !dryRun,
        fsOps
      })
      if (!canonCheck.ok) {
        errors.push(
          `Inconsistent downgrade handoff for ${convId} in ${slotDir}: ${canonCheck.reason}`
        )
        items.push({
          conversationId: convId,
          slotDir,
          canonicalDir: handoff.canonicalAppDataDir,
          status: 'error-inconsistent-handoff'
        })
        continue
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

  return { errors, items }
}
