// Scope-authorized journal recovery, post-publish retirement completion, and journal inspection.

import { randomUUID } from 'node:crypto'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  EXPORT_JOURNALS_DIR,
  RETIRE_DB_SUFFIXES,
  captureStoreContentFingerprint,
  compareCodePoint,
  contentFingerprintsEqual,
  describeFingerprintDiff,
  findActiveSlotArtifacts,
  fingerprintTreeStrict,
  hasCode,
  hashFileSha256,
  isSafeConversationId,
  sameResolvedPath,
  statSafe,
  validateSqliteDatabase
} from './export-antigravity-slots-fingerprint.mjs'
import {
  hasAnyArchivedFilesInRetireSlots,
  readDowngradeHandoffStrict,
  verifyRetireSlotsMatchSourceManifest,
  writeJsonAtomic
} from './export-antigravity-slots-handoff.mjs'

export function isSlotDirWithinRoots(slotDir, slotRoots, platform = process.platform) {
  if (
    typeof slotDir !== 'string' ||
    !slotDir ||
    !Array.isArray(slotRoots) ||
    slotRoots.length === 0
  ) {
    return false
  }
  const norm = (p) => (platform === 'win32' ? resolve(p).toLowerCase() : resolve(p))
  const target = norm(slotDir)
  return slotRoots.some((root) => {
    const rel = relative(norm(root), target)
    return (
      rel !== '' &&
      rel !== '..' &&
      !rel.startsWith(`..${sep}`) &&
      !rel.startsWith('../') &&
      !isAbsolute(rel)
    )
  })
}

export function extractJournalSlotDirs(journal) {
  const dirs = new Set()
  if (Array.isArray(journal?.retireSlots)) {
    for (const entry of journal.retireSlots) {
      if (typeof entry?.slotDir === 'string' && entry.slotDir) {
        dirs.add(resolve(entry.slotDir))
      }
    }
  }
  if (Array.isArray(journal?.retireSlotDirs)) {
    for (const dir of journal.retireSlotDirs) {
      if (typeof dir === 'string' && dir) {
        dirs.add(resolve(dir))
      }
    }
  }
  if (typeof journal?.slotDir === 'string' && journal.slotDir) {
    dirs.add(resolve(journal.slotDir))
  }
  return [...dirs].sort(compareCodePoint)
}

/** Authorizes recovery ONLY when conversationId matches filterIds (if any) AND ALL slotDirs lie within active slotRoots. */
export function evaluateJournalScope(
  journal,
  { slotRoots, filterIds = null, platform = process.platform }
) {
  const convId = typeof journal?.conversationId === 'string' ? journal.conversationId : null
  const slotDirs = extractJournalSlotDirs(journal)
  const idInScope = !filterIds || (convId !== null && filterIds.has(convId))
  const allSlotsInScope =
    slotDirs.length > 0 && slotDirs.every((dir) => isSlotDirWithinRoots(dir, slotRoots, platform))
  const outOfScopeReasons = []
  if (!allSlotsInScope) {
    outOfScopeReasons.push('slot-root')
  }
  if (!idInScope) {
    outOfScopeReasons.push('conversation-id')
  }
  return {
    inScope: idInScope && allSlotsInScope,
    idInScope,
    allSlotsInScope,
    outOfScopeReasons,
    slotDirs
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
  const convId = journal.conversationId
  const canonicalDir = resolve(journal.canonicalDir)
  const primarySlotDir =
    typeof journal.slotDir === 'string'
      ? resolve(journal.slotDir)
      : Array.isArray(journal.retireSlots) && journal.retireSlots[0]?.slotDir
        ? resolve(journal.retireSlots[0].slotDir)
        : null
  const childIds = Array.isArray(journal.childBrainIds)
    ? journal.childBrainIds
    : Object.keys(journal.expectedFingerprint?.childBrainSnaps ?? {})
  const canonDbStat = await statSafe(
    fsOps.lstat(join(canonicalDir, 'conversations', `${convId}.db`))
  )
  if (
    !canonDbStat ||
    canonDbStat.isSymbolicLink() ||
    !canonDbStat.isFile() ||
    canonDbStat.size === 0
  ) {
    return { ok: false, diffs: ['db:missing'], reason: 'canonical-db-missing' }
  }
  if (validateSqlite) {
    try {
      await validateSqliteDatabase(canonicalDir, convId, fsOps)
    } catch (error) {
      return {
        ok: false,
        diffs: ['db:sqlite-invalid'],
        reason: error instanceof Error ? error.message : String(error)
      }
    }
  }
  const publishedFingerprint = await captureStoreContentFingerprint(
    canonicalDir,
    convId,
    fsOps,
    childIds,
    { excludeIndependentInDirs: { slotDir: primarySlotDir, canonicalDir } }
  )
  if (!contentFingerprintsEqual(publishedFingerprint, journal.expectedFingerprint)) {
    const diffs = describeFingerprintDiff(publishedFingerprint, journal.expectedFingerprint)
    return { ok: false, diffs, reason: `canonical-fingerprint-mismatch (${diffs.join(', ')})` }
  }
  return { ok: true, diffs: [] }
}

/** Completes a durable `canonical-published-retiring` journal forward-idempotently after verifying canonical AND source manifests. */
export async function completeCanonicalPublishedRetirement(
  txDir,
  journalPath,
  journal,
  fsOps,
  { skipCanonicalReverify = false, platform = process.platform } = {}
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
      relatedSlotDirs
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

  const committedJournal = { ...journal, phase: 'committed' }
  await writeJsonAtomic(journalPath, committedJournal, fsOps)
  await fsOps.rm(txDir, { recursive: true, force: true })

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
        journalPath,
        canonicalDir: resolvedHome,
        conversationId: null,
        slotDir: null,
        slotDirs: [],
        phase: 'corrupt',
        journal: null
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
        journalPath,
        canonicalDir: resolvedHome,
        conversationId: typeof journal.conversationId === 'string' ? journal.conversationId : null,
        slotDir: typeof journal.slotDir === 'string' ? resolve(journal.slotDir) : null,
        slotDirs: extractJournalSlotDirs(journal),
        phase: String(journal.phase),
        journal
      })
    }
  }
  return unfinished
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
    if (journal.phase === 'prepared' || journal.phase === 'committed') {
      if (!dryRun && scope.inScope) {
        await fsOps.rm(txDir, { recursive: true, force: true })
      }
      continue
    }
    if (!scope.inScope) {
      outcomes.push({
        action: 'out-of-scope',
        txDir,
        canonicalDir: resolvedHome,
        conversationId: typeof journal.conversationId === 'string' ? journal.conversationId : null,
        slotDir:
          typeof journal.slotDir === 'string'
            ? resolve(journal.slotDir)
            : (scope.slotDirs[0] ?? null),
        slotDirs: scope.slotDirs,
        phase: String(journal.phase),
        outOfScopeReasons: scope.outOfScopeReasons
      })
      continue
    }

    if (journal.phase === 'committing') {
      if (dryRun) {
        outcomes.push({
          action: 'pending-dry-run',
          txDir,
          canonicalDir: resolvedHome,
          conversationId: journal.conversationId,
          slotDir:
            typeof journal.slotDir === 'string'
              ? resolve(journal.slotDir)
              : (scope.slotDirs[0] ?? null),
          slotDirs: scope.slotDirs,
          phase: 'committing'
        })
      } else {
        await rollbackExportTransaction(txDir, journal, platform, fsOps)
        outcomes.push({
          action: 'rolled-back',
          txDir,
          conversationId: journal.conversationId,
          canonicalDir: resolvedHome,
          slotDir: typeof journal.slotDir === 'string' ? resolve(journal.slotDir) : null
        })
      }
      continue
    }

    if (journal.phase === 'canonical-published-retiring') {
      const primarySlotDir =
        typeof journal.slotDir === 'string' ? resolve(journal.slotDir) : (scope.slotDirs[0] ?? null)
      const canonCheck = await verifyPublishedCanonicalMatchesJournal(journal, fsOps, {
        validateSqlite: !dryRun
      })
      if (!canonCheck.ok) {
        outcomes.push({
          action: 'canonical-changed',
          txDir,
          canonicalDir: resolvedHome,
          conversationId: journal.conversationId,
          slotDir: primarySlotDir,
          slotDirs: scope.slotDirs,
          diffs: canonCheck.diffs,
          reason: canonCheck.reason
        })
        continue
      }
      const sourceCheck = await verifyRetireSlotsMatchSourceManifest(journal, fsOps)
      if (!sourceCheck.ok) {
        const hasArchived = await hasAnyArchivedFilesInRetireSlots(
          Array.isArray(journal.retireSlots) ? journal.retireSlots : [],
          fsOps
        )
        const primaryActiveDb = Boolean(
          primarySlotDir &&
          (
            await statSafe(
              fsOps.lstat(join(primarySlotDir, 'conversations', `${journal.conversationId}.db`))
            )
          )?.isFile()
        )
        outcomes.push({
          action: 'source-changed',
          txDir,
          canonicalDir: resolvedHome,
          conversationId: journal.conversationId,
          slotDir: primarySlotDir,
          slotDirs: scope.slotDirs,
          diffs: sourceCheck.diffs,
          changedSlots: sourceCheck.changedSlots,
          canSupersedeWithForce: Boolean(force && !hasArchived && primaryActiveDb),
          journal
        })
        continue
      }
      if (dryRun) {
        outcomes.push({
          action: 'pending-dry-run',
          txDir,
          canonicalDir: resolvedHome,
          conversationId: journal.conversationId,
          slotDir: primarySlotDir,
          slotDirs: scope.slotDirs,
          phase: 'canonical-published-retiring'
        })
      } else {
        const completed = await completeCanonicalPublishedRetirement(
          txDir,
          journalPath,
          journal,
          fsOps,
          { platform }
        )
        outcomes.push({ action: 'completed-retirement', txDir, ...completed })
      }
      continue
    }

    outcomes.push({
      action: 'unknown-phase',
      txDir,
      canonicalDir: resolvedHome,
      conversationId: typeof journal.conversationId === 'string' ? journal.conversationId : null,
      slotDir: typeof journal.slotDir === 'string' ? resolve(journal.slotDir) : null,
      slotDirs: scope.slotDirs,
      phase: String(journal.phase)
    })
  }
  return outcomes
}
