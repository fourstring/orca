// Scope-authorized journal recovery, post-publish retirement completion, and journal inspection.

import { randomUUID } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'
import {
  EXPORT_JOURNALS_DIR,
  RETIRE_DB_SUFFIXES,
  compareCodePoint,
  contentFingerprintsEqual,
  findActiveSlotArtifacts,
  fingerprintTreeStrict,
  hasCode,
  hashFileSha256,
  isSafeConversationId,
  isSafeJournalId,
  sameResolvedPath,
  statSafe,
  verifyCanonicalMatchesFingerprint
} from './export-antigravity-slots-fingerprint.mjs'
import {
  collectTransitiveSupersedesIds,
  filterEligibleSupersededRetiring,
  getJournalSupersedesIds,
  hasAnyArchivedFilesInRetireSlots,
  readDowngradeHandoffStrict,
  removeSupersededJournalDirs,
  verifyCommittedJournalSupersession,
  verifyHandoffsSupersedeJournal,
  verifyRetireSlotsMatchSourceManifest,
  writeJsonAtomic
} from './export-antigravity-slots-handoff.mjs'
import {
  evaluateJournalScope,
  extractJournalSlotDirs,
  inspectUnfinishedExportJournals,
  isSlotDirWithinRoots,
  orderRetiringBySupersession
} from './export-antigravity-slots-scan.mjs'

export {
  evaluateJournalScope,
  extractJournalSlotDirs,
  inspectUnfinishedExportJournals,
  isSlotDirWithinRoots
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
  for (const sfx of RETIRE_DB_SUFFIXES) {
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

export async function verifyPublishedCanonicalMatchesJournal(
  journal,
  fsOps,
  { validateSqlite = true } = {}
) {
  const primarySlotDir =
    typeof journal.slotDir === 'string'
      ? resolve(journal.slotDir)
      : Array.isArray(journal.retireSlots) && journal.retireSlots[0]?.slotDir
        ? resolve(journal.retireSlots[0].slotDir)
        : null
  return verifyCanonicalMatchesFingerprint(
    journal.canonicalDir,
    journal.conversationId,
    journal.expectedFingerprint,
    {
      primarySlotDir,
      childIds: Array.isArray(journal.childBrainIds) ? journal.childBrainIds : null,
      validateSqlite,
      fsOps
    }
  )
}

/** Completes a durable `canonical-published-retiring` journal forward-idempotently after verifying canonical AND source manifests. */
export async function completeCanonicalPublishedRetirement(
  txDir,
  journalPath,
  journal,
  fsOps,
  {
    skipCanonicalReverify = false,
    platform = process.platform,
    extraSupersedesJournalIds = []
  } = {}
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
    const canonCheck = await verifyPublishedCanonicalMatchesJournal(journal, fsOps, {
      validateSqlite: true
    })
    if (!canonCheck.ok) {
      const err = new Error(
        `Cannot complete retirement for ${convId}: canonical store ${canonicalDir} no longer matches published fingerprint (${canonCheck.diffs.join(', ')})`
      )
      err.code = 'RECOVERY_CANONICAL_CHANGED'
      err.diffs = canonCheck.diffs
      throw err
    }
  }

  const sourceCheck = await verifyRetireSlotsMatchSourceManifest(journal, fsOps)
  if (!sourceCheck.ok) {
    const err = new Error(
      `Refusing to retire ${convId}: source slot(s) changed since canonical publication (${sourceCheck.diffs.join(', ')}); both active slot and canonical preserved.`
    )
    err.code = 'RECOVERY_SOURCE_CHANGED'
    err.diffs = sourceCheck.diffs
    err.changedSlots = sourceCheck.changedSlots
    throw err
  }

  const handedOffAt = journal.handedOffAt ?? journal.createdAt ?? new Date().toISOString()
  const primarySlotDir = resolve(journal.slotDir ?? retireSlots[0].slotDir)
  const relatedSlotDirs = retireSlots.map((entry) => resolve(entry.slotDir))
  const handoffGroupId =
    typeof journal.handoffGroupId === 'string' && journal.handoffGroupId
      ? journal.handoffGroupId
      : randomUUID()
  const fallbackTxId = basename(resolve(txDir))
  const transactionId = isSafeJournalId(journal.transactionId)
    ? journal.transactionId
    : isSafeJournalId(fallbackTxId)
      ? fallbackTxId
      : undefined
  const supersedesJournalIds = [
    ...new Set([
      ...getJournalSupersedesIds(journal),
      ...extraSupersedesJournalIds.filter((id) => isSafeJournalId(id))
    ])
  ].sort(compareCodePoint)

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
      exportedFingerprint: journal.expectedFingerprint,
      handoffGroupId,
      primarySlotDir,
      relatedSlotDirs,
      ...(transactionId ? { transactionId } : {}),
      ...(supersedesJournalIds.length > 0 ? { supersedesJournalIds } : {})
    }
    await writeJsonAtomic(handoffPath, handoffManifest, fsOps)
    await retireExportedSlotFiles(slotDir, convId, retiredArchiveDir, fsOps, slotChildIds)

    const remaining = await findActiveSlotArtifacts(slotDir, convId, fsOps, slotChildIds)
    if (remaining.length > 0) {
      throw new Error(
        `Incomplete slot retirement for ${convId} in ${slotDir}; active artifacts remain: ${remaining.join(', ')}`
      )
    }
    const verifiedHandoff = await readDowngradeHandoffStrict(handoffPath, convId, fsOps, platform)
    if (
      verifiedHandoff.state !== 'handed-off-to-canonical' ||
      !sameResolvedPath(verifiedHandoff.canonicalAppDataDir, canonicalDir, platform) ||
      !contentFingerprintsEqual(verifiedHandoff.exportedFingerprint, journal.expectedFingerprint)
    ) {
      throw new Error(`Handoff verification mismatch for ${convId} at ${handoffPath}`)
    }
  }

  const committedJournal = {
    ...journal,
    ...(transactionId ? { transactionId } : {}),
    ...(supersedesJournalIds.length > 0 ? { supersedesJournalIds } : {}),
    phase: 'committed'
  }
  await writeJsonAtomic(journalPath, committedJournal, fsOps)
  // Remove superseded journals BEFORE deleting this committed journal so a cleanup failure stays durably recoverable.
  await removeSupersededJournalDirs(canonicalDir, supersedesJournalIds, txDir, fsOps, platform)
  await fsOps.rm(txDir, { recursive: true, force: true })
  if (await statSafe(fsOps.lstat(txDir))) {
    throw new Error(`Failed to remove committed export journal directory ${txDir}`)
  }

  return {
    conversationId: convId,
    slotDir: primarySlotDir,
    canonicalDir,
    mode: journal.mode === 'handoff-identical' ? 'handoff-identical' : 'publish',
    wasOverwrite: Boolean(journal.wasOverwrite),
    brainCopied: Boolean(journal.brainCopied),
    childBrainCount: Number(journal.childBrainCount ?? 0),
    annotationCopied: Boolean(journal.annotationCopied),
    handoffPath: resolve(retireSlots[0].handoffPath),
    retiredArchiveDir: resolve(retireSlots[0].retiredArchiveDir),
    retiredSlotDirs: relatedSlotDirs,
    handoffPaths: retireSlots.map((entry) => resolve(entry.handoffPath)),
    handoffGroupId,
    exportedFingerprint: journal.expectedFingerprint
  }
}

const pendingDryRunOutcome = (item, phase) => ({
  action: 'pending-dry-run',
  txDir: item.txDir,
  canonicalDir: item.canonicalDir,
  conversationId: item.convId,
  slotDir: item.primarySlotDir,
  slotDirs: item.slotDirs,
  phase
})

const cleanedSupersededOutcome = (item) => ({
  action: 'cleaned-superseded',
  txDir: item.txDir,
  canonicalDir: item.canonicalDir,
  conversationId: item.convId,
  slotDir: item.primarySlotDir
})

const markSupersededByActive = (entries, handledIds, outcomes) => {
  for (const old of entries) {
    handledIds.add(old.journalId)
    outcomes.push({
      action: 'superseded-by-active-journal',
      txDir: old.txDir,
      canonicalDir: old.canonicalDir,
      conversationId: old.convId
    })
  }
}

/** Inspects all journals in `canonicalDir`, mutating ONLY in-scope journals when `!dryRun` and source/canonical checks pass. */
export async function recoverAuthorizedExportJournals({
  canonicalDir,
  slotRoots,
  filterIds = null,
  dryRun = false,
  force = false,
  platform = process.platform,
  fsOps,
  rollbackExportTransaction
}) {
  const resolvedHome = resolve(canonicalDir)
  const journalsRoot = join(resolvedHome, EXPORT_JOURNALS_DIR)
  const entries = (
    await fsOps
      .readdir(journalsRoot, { withFileTypes: true })
      .catch((error) => (hasCode(error, 'ENOENT', 'ENOTDIR') ? [] : Promise.reject(error)))
  ).sort((a, b) => compareCodePoint(a.name, b.name))

  const outcomes = []
  const inScopeCommitting = []
  const committedByConv = new Map()
  const retiringByConv = new Map()
  const pushConvMap = (map, convId, value) => {
    const list = map.get(convId) ?? []
    list.push(value)
    map.set(convId, list)
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue
    }
    const txDir = resolve(join(journalsRoot, entry.name))
    const journalPath = join(txDir, 'journal.json')
    const raw = await fsOps
      .readFile(journalPath, 'utf8')
      .catch((error) => (hasCode(error, 'ENOENT', 'ENOTDIR') ? null : Promise.reject(error)))
    if (raw === null) {
      if (
        !dryRun &&
        (!filterIds || [...filterIds].some((id) => entry.name.startsWith(`${String(id)}-`)))
      ) {
        await fsOps.rm(txDir, { recursive: true, force: true }).catch(() => undefined)
      }
      continue
    }
    let journal
    try {
      journal = JSON.parse(raw)
    } catch {
      outcomes.push({
        action: 'corrupt',
        txDir,
        canonicalDir: resolvedHome,
        conversationId: null,
        slotDir: null,
        slotDirs: [],
        phase: 'corrupt'
      })
      continue
    }

    const scope = evaluateJournalScope(journal, { slotRoots, filterIds, platform })
    if (journal.phase === 'prepared') {
      if (!dryRun && scope.inScope) {
        await fsOps.rm(txDir, { recursive: true, force: true })
      }
      continue
    }
    const convId = typeof journal.conversationId === 'string' ? journal.conversationId : null
    const primarySlotDir =
      typeof journal.slotDir === 'string' ? resolve(journal.slotDir) : (scope.slotDirs[0] ?? null)
    if (!scope.inScope) {
      if (journal.phase !== 'committed') {
        outcomes.push({
          action: 'out-of-scope',
          txDir,
          canonicalDir: resolvedHome,
          conversationId: convId,
          slotDir: primarySlotDir,
          slotDirs: scope.slotDirs,
          phase: String(journal.phase),
          outOfScopeReasons: scope.outOfScopeReasons
        })
      }
      continue
    }

    const parsedEntry = {
      journalId: entry.name,
      txDir,
      journalPath,
      canonicalDir: resolvedHome,
      convId,
      primarySlotDir,
      slotDirs: scope.slotDirs,
      supersedesIds: getJournalSupersedesIds(journal),
      journal
    }
    if (journal.phase === 'committing') {
      inScopeCommitting.push(parsedEntry)
    } else if (journal.phase === 'committed') {
      if (!convId) {
        if (!dryRun) {
          await fsOps.rm(txDir, { recursive: true, force: true })
        }
      } else {
        pushConvMap(committedByConv, convId, parsedEntry)
      }
    } else if (journal.phase === 'canonical-published-retiring' && convId) {
      pushConvMap(retiringByConv, convId, parsedEntry)
    } else {
      outcomes.push({
        action: 'unknown-phase',
        txDir,
        canonicalDir: resolvedHome,
        conversationId: convId,
        slotDir: primarySlotDir,
        slotDirs: scope.slotDirs,
        phase: String(journal.phase)
      })
    }
  }

  // Pass 2: Roll back in-scope `committing` journals BEFORE inspecting retiring journals.
  const committingSupersededIds = new Map()
  for (const item of inScopeCommitting) {
    if (dryRun) {
      outcomes.push(pendingDryRunOutcome(item, 'committing'))
      if (item.convId && item.supersedesIds.length > 0) {
        const set = committingSupersededIds.get(item.convId) ?? new Set()
        item.supersedesIds.forEach((id) => set.add(id))
        committingSupersededIds.set(item.convId, set)
      }
    } else {
      await rollbackExportTransaction(item.txDir, item.journal, platform, fsOps)
      outcomes.push({
        action: 'rolled-back',
        txDir: item.txDir,
        conversationId: item.convId,
        canonicalDir: resolvedHome,
        slotDir: item.primarySlotDir
      })
    }
  }

  // Pass 3: Process committed supersession cleanup, then retiring journals in newest-first supersession order.
  const allConvIds = [...new Set([...committedByConv.keys(), ...retiringByConv.keys()])].sort(
    compareCodePoint
  )
  for (const convId of allConvIds) {
    const retiringList = retiringByConv.get(convId) ?? []
    const retiringById = new Map(retiringList.map((entry) => [entry.journalId, entry]))
    const handledIds = new Set()

    for (const cEntry of committedByConv.get(convId) ?? []) {
      const remainingOnDisk = []
      for (const oldId of collectTransitiveSupersedesIds(cEntry, retiringById)) {
        if (await statSafe(fsOps.lstat(join(journalsRoot, oldId)))) {
          remainingOnDisk.push(oldId)
        }
      }
      if (remainingOnDisk.length === 0) {
        if (!dryRun) {
          await fsOps.rm(cEntry.txDir, { recursive: true, force: true })
        }
        continue
      }
      const eligible = await filterEligibleSupersededRetiring(
        cEntry,
        retiringById,
        handledIds,
        platform,
        fsOps
      )
      const eligibleIds = new Set(eligible.map((entry) => entry.journalId))
      if (
        !remainingOnDisk.every((id) => eligibleIds.has(id)) ||
        !(await verifyCommittedJournalSupersession(cEntry.journal, { dryRun, platform, fsOps }))
      ) {
        continue
      }
      if (dryRun) {
        for (const old of eligible) {
          handledIds.add(old.journalId)
          outcomes.push(pendingDryRunOutcome(old, 'superseded-cleanup'))
        }
      } else {
        await removeSupersededJournalDirs(
          resolvedHome,
          eligible.map((entry) => entry.journalId),
          cEntry.txDir,
          fsOps,
          platform
        )
        for (const old of eligible) {
          handledIds.add(old.journalId)
          outcomes.push(cleanedSupersededOutcome(old))
        }
        await fsOps.rm(cEntry.txDir, { recursive: true, force: true })
        if (await statSafe(fsOps.lstat(cEntry.txDir))) {
          throw new Error(`Failed to remove committed export journal directory ${cEntry.txDir}`)
        }
      }
    }

    for (const item of orderRetiringBySupersession(retiringList)) {
      if (handledIds.has(item.journalId)) {
        continue
      }
      const canonCheck = await verifyPublishedCanonicalMatchesJournal(item.journal, fsOps, {
        validateSqlite: !dryRun
      })
      if (!canonCheck.ok) {
        const retireSlots = Array.isArray(item.journal.retireSlots) ? item.journal.retireSlots : []
        if (!(await hasAnyArchivedFilesInRetireSlots(retireSlots, fsOps))) {
          const supersededByHandoffs = await verifyHandoffsSupersedeJournal(item, {
            isSlotInScope: (dir) => isSlotDirWithinRoots(dir, slotRoots, platform),
            dryRun,
            platform,
            fsOps
          })
          if (supersededByHandoffs) {
            handledIds.add(item.journalId)
            if (dryRun) {
              outcomes.push(pendingDryRunOutcome(item, 'superseded-cleanup'))
            } else {
              await removeSupersededJournalDirs(
                resolvedHome,
                [item.journalId],
                null,
                fsOps,
                platform
              )
              outcomes.push(cleanedSupersededOutcome(item))
            }
            continue
          }
          if (dryRun && committingSupersededIds.get(convId)?.has(item.journalId)) {
            markSupersededByActive([item], handledIds, outcomes)
            continue
          }
        }
        outcomes.push({
          action: 'canonical-changed',
          txDir: item.txDir,
          canonicalDir: resolvedHome,
          conversationId: item.convId,
          slotDir: item.primarySlotDir,
          slotDirs: item.slotDirs,
          diffs: canonCheck.diffs,
          reason: canonCheck.reason
        })
        continue
      }

      const eligibleSuperseded = await filterEligibleSupersededRetiring(
        item,
        retiringById,
        handledIds,
        platform,
        fsOps
      )
      const sourceCheck = await verifyRetireSlotsMatchSourceManifest(item.journal, fsOps)
      if (!sourceCheck.ok) {
        const retireSlots = Array.isArray(item.journal.retireSlots) ? item.journal.retireSlots : []
        const hasArchived = await hasAnyArchivedFilesInRetireSlots(retireSlots, fsOps)
        const primaryActiveDb = Boolean(
          item.primarySlotDir &&
          (
            await statSafe(
              fsOps.lstat(join(item.primarySlotDir, 'conversations', `${item.convId}.db`))
            )
          )?.isFile()
        )
        outcomes.push({
          action: 'source-changed',
          txDir: item.txDir,
          journalId: item.journalId,
          canonicalDir: resolvedHome,
          conversationId: item.convId,
          slotDir: item.primarySlotDir,
          slotDirs: item.slotDirs,
          diffs: sourceCheck.diffs,
          changedSlots: sourceCheck.changedSlots,
          canSupersedeWithForce: Boolean(force && !hasArchived && primaryActiveDb),
          supersededTxDirs: eligibleSuperseded.map((entry) => entry.txDir),
          supersedesJournalIds: [
            ...new Set([
              item.journalId,
              ...item.supersedesIds,
              ...eligibleSuperseded.map((entry) => entry.journalId)
            ])
          ].sort(compareCodePoint),
          journal: item.journal
        })
        markSupersededByActive(eligibleSuperseded, handledIds, outcomes)
        continue
      }

      if (dryRun) {
        outcomes.push(pendingDryRunOutcome(item, 'canonical-published-retiring'))
        markSupersededByActive(eligibleSuperseded, handledIds, outcomes)
      } else {
        const completed = await completeCanonicalPublishedRetirement(
          item.txDir,
          item.journalPath,
          item.journal,
          fsOps,
          {
            platform,
            extraSupersedesJournalIds: eligibleSuperseded.map((entry) => entry.journalId)
          }
        )
        eligibleSuperseded.forEach((old) => handledIds.add(old.journalId))
        outcomes.push({ action: 'completed-retirement', txDir: item.txDir, ...completed })
      }
    }
  }
  return outcomes
}
