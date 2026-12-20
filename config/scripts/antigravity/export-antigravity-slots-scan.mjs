// Slot-level candidate scanning, shared copy-in-progress eligibility, and duplicate-slot resolution.

import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  COPY_IN_PROGRESS_FILE,
  EXPORT_JOURNALS_DIR,
  SLOT_ORIGIN_FILE,
  captureStoreContentFingerprint,
  checkSlotCopyInProgressEligibility,
  classifySlotMigrationMarker,
  compareCodePoint,
  contentFingerprintsEqual,
  hasCode,
  isSafeConversationId,
  isTemporarySlotFolderName,
  readSlotOriginStrict
} from './export-antigravity-slots-fingerprint.mjs'

/** Scans all slot roots using the exact slot-level eligibility rules shared between dry-run and execution. */
export async function scanEligibleSlotCandidates({
  slotRoots,
  explicitCanonicalDir,
  allowMissingOrigin,
  overrideOrigin,
  allowMissingSlotRoots,
  filterIds,
  discoveredHomes,
  foundFilterIds,
  existingErrorConvIds,
  warnings,
  errors,
  items,
  fsOps
}) {
  const candidatesByConv = new Map()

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
      if (origin?.temporaryCopySlot) {
        continue
      }
      const copyEligibility = await checkSlotCopyInProgressEligibility(slotDir, fsOps)

      let convEntries
      try {
        convEntries = await fsOps.readdir(join(slotDir, 'conversations'), { withFileTypes: true })
      } catch (error) {
        if (hasCode(error, 'ENOENT', 'ENOTDIR')) {
          continue
        }
        throw new Error(
          `Cannot read slot conversations directory ${join(slotDir, 'conversations')}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error }
        )
      }

      for (const convEntry of convEntries) {
        if (!convEntry.isFile() || !convEntry.name.endsWith('.db')) {
          continue
        }
        if (
          convEntry.name.startsWith('.') ||
          convEntry.name.includes('.tmp') ||
          convEntry.name.includes('.export-tmp')
        ) {
          continue
        }
        const convId = convEntry.name.slice(0, -3)
        if (!isSafeConversationId(convId)) {
          continue
        }
        if (filterIds && !filterIds.has(convId)) {
          continue
        }
        if (!copyEligibility.eligible) {
          foundFilterIds.add(convId)
          existingErrorConvIds.add(convId)
          const sourceNote = copyEligibility.sourceConversationId
            ? ` (source: ${copyEligibility.sourceConversationId})`
            : ''
          const recoveryHint = `Stop Orca, verify whether the fork into ${resolve(slotDir)} completed, and clean up the interrupted target slot before retrying.`
          errors.push(
            `Slot ${resolve(slotDir)} (conversation ${convId}) has an unfinished copy/fork marker (${COPY_IN_PROGRESS_FILE}${sourceNote}); refusing export of unfinalized slot. ${recoveryHint}`
          )
          items.push({
            conversationId: convId,
            slotDir: resolve(slotDir),
            ...(origin
              ? { canonicalDir: origin.canonicalAppDataDir, homeKind: origin.homeKind }
              : {}),
            status: 'blocked-copy-in-progress',
            reason: copyEligibility.reason,
            copySourceConversationId: copyEligibility.sourceConversationId,
            recoveryHint
          })
          continue
        }

        let targetCanonicalDir
        if (origin) {
          if (
            explicitCanonicalDir &&
            origin.canonicalAppDataDir !== explicitCanonicalDir &&
            !overrideOrigin
          ) {
            errors.push(
              `Origin mismatch for ${convId} in ${slotDir}: recorded canonical home is ${origin.canonicalAppDataDir} (${origin.homeKind}), refusing override to ${explicitCanonicalDir} without --override-origin`
            )
            items.push({
              conversationId: convId,
              slotDir: resolve(slotDir),
              canonicalDir: origin.canonicalAppDataDir,
              status: 'error-origin-mismatch'
            })
            foundFilterIds.add(convId)
            existingErrorConvIds.add(convId)
            continue
          }
          targetCanonicalDir =
            explicitCanonicalDir && overrideOrigin
              ? explicitCanonicalDir
              : origin.canonicalAppDataDir
        } else if (explicitCanonicalDir && allowMissingOrigin) {
          targetCanonicalDir = explicitCanonicalDir
          warnings.push(
            `Slot ${slotDir} lacks ${SLOT_ORIGIN_FILE}; using explicit --canonical-dir override ${explicitCanonicalDir}`
          )
        } else {
          errors.push(
            `Slot ${slotDir} (conversation ${convId}) is missing canonical origin metadata (${SLOT_ORIGIN_FILE}); refusing ambiguous export without --allow-missing-origin --canonical-dir <path>`
          )
          items.push({
            conversationId: convId,
            slotDir: resolve(slotDir),
            status: 'error-missing-origin'
          })
          foundFilterIds.add(convId)
          existingErrorConvIds.add(convId)
          continue
        }

        foundFilterIds.add(convId)
        discoveredHomes.add(targetCanonicalDir)
        const markerStatus = await classifySlotMigrationMarker(
          slotDir,
          convId,
          fsOps,
          targetCanonicalDir
        )
        if (markerStatus.state === 'unchanged') {
          items.push({
            conversationId: convId,
            slotDir: resolve(slotDir),
            canonicalDir: targetCanonicalDir,
            status: 'skipped-migrating'
          })
          continue
        }
        if (markerStatus.state === 'unknown') {
          errors.push(
            `Slot ${slotDir} (conversation ${convId}) has unknown staged migration state (${markerStatus.reason}); refusing export`
          )
          items.push({
            conversationId: convId,
            slotDir: resolve(slotDir),
            canonicalDir: targetCanonicalDir,
            status: 'error-unknown-migration',
            reason: markerStatus.reason
          })
          existingErrorConvIds.add(convId)
          continue
        }

        const fingerprint = await captureStoreContentFingerprint(slotDir, convId, fsOps, [], {
          excludeIndependentInDirs: {
            slotDir: resolve(slotDir),
            canonicalDir: targetCanonicalDir
          }
        })
        const list = candidatesByConv.get(convId) ?? []
        list.push({
          convId,
          slotDir: resolve(slotDir),
          canonicalDir: targetCanonicalDir,
          homeKind: origin?.homeKind ?? 'override',
          fingerprint
        })
        candidatesByConv.set(convId, list)
      }
    }
  }

  return candidatesByConv
}

/** Resolves multi-slot duplicates consistently: identical copies retire together; diverging copies fail closed unless explicitly resolved. */
export function resolveDuplicateSlotCandidates({
  candidatesByConv,
  preferSlotDir,
  warnings,
  errors,
  items,
  existingErrorConvIds
}) {
  const selected = []
  for (const [convId, list] of [...candidatesByConv.entries()].sort(([a], [b]) =>
    a.localeCompare(b)
  )) {
    if (list.length === 1) {
      selected.push({ ...list[0], extraIdenticalSlotDirs: [], supersededSlotDirs: [] })
      continue
    }
    const allSameTarget = list.every((c) => c.canonicalDir === list[0].canonicalDir)
    const allIdentical =
      allSameTarget &&
      list.every((c) => contentFingerprintsEqual(c.fingerprint, list[0].fingerprint))
    if (allIdentical) {
      warnings.push(
        `Conversation ${convId} appears identically in ${list.length} slots; handing off and retiring all ${list.length} slots (${list.map((c) => c.slotDir).join(', ')})`
      )
      selected.push({
        ...list[0],
        extraIdenticalSlotDirs: list.slice(1).map((c) => c.slotDir),
        supersededSlotDirs: []
      })
      continue
    }
    const preferred = preferSlotDir ? list.find((c) => c.slotDir === preferSlotDir) : undefined
    if (preferred) {
      const sameOriginOthers = list.filter(
        (c) => c.slotDir !== preferred.slotDir && c.canonicalDir === preferred.canonicalDir
      )
      const crossHomeOthers = list.filter(
        (c) => c.slotDir !== preferred.slotDir && c.canonicalDir !== preferred.canonicalDir
      )
      if (crossHomeOthers.length > 0) {
        const otherHomes = crossHomeOthers
          .map((c) => `${c.slotDir} -> ${c.canonicalDir}`)
          .join('; ')
        errors.push(
          `Conflicting copies of conversation ${convId} target different canonical homes (${otherHomes}); refusing ambiguous --prefer-slot resolution`
        )
        items.push({
          conversationId: convId,
          slotDirs: list.map((c) => c.slotDir),
          status: 'conflict-multiple-slots'
        })
        existingErrorConvIds.add(convId)
        continue
      }
      if (sameOriginOthers.length > 0) {
        warnings.push(
          `Conversation ${convId} resolved via --prefer-slot ${preferred.slotDir}; non-destructively retiring superseded same-origin slot(s): ${sameOriginOthers.map((c) => c.slotDir).join(', ')}`
        )
      }
      selected.push({
        ...preferred,
        extraIdenticalSlotDirs: [],
        supersededSlotDirs: sameOriginOthers.map((c) => c.slotDir)
      })
      continue
    }
    const slotList = list.map((c) => `${c.slotDir} -> ${c.canonicalDir}`).join('; ')
    errors.push(
      `Conflicting copies of conversation ${convId} found across multiple slots (${slotList}); specify --prefer-slot <path> to resolve explicitly`
    )
    items.push({
      conversationId: convId,
      slotDirs: list.map((c) => c.slotDir),
      status: 'conflict-multiple-slots'
    })
    existingErrorConvIds.add(convId)
  }
  return selected
}

export const makeCanonicalConvKey = (homeDir, convId, platform = process.platform) =>
  `${platform === 'win32' ? resolve(homeDir).toLowerCase() : resolve(homeDir)}\0${convId}`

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
  for (const entry of Array.isArray(journal?.retireSlots) ? journal.retireSlots : []) {
    if (typeof entry?.slotDir === 'string' && entry.slotDir) {
      dirs.add(resolve(entry.slotDir))
    }
  }
  for (const dir of Array.isArray(journal?.retireSlotDirs) ? journal.retireSlotDirs : []) {
    if (typeof dir === 'string' && dir) {
      dirs.add(resolve(dir))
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
  const outOfScopeReasons = [
    ...(!allSlotsInScope ? ['slot-root'] : []),
    ...(!idInScope ? ['conversation-id'] : [])
  ]
  return {
    inScope: idInScope && allSlotsInScope,
    idInScope,
    allSlotsInScope,
    outOfScopeReasons,
    slotDirs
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

/** Orders retiring journals so superseding (newer) generations are evaluated before superseded (older) ones. */
export function orderRetiringBySupersession(entries) {
  const byId = new Map(entries.map((entry) => [entry.journalId, entry]))
  const inDegree = new Map(entries.map((entry) => [entry.journalId, 0]))
  for (const entry of entries) {
    for (const targetId of entry.supersedesIds) {
      if (targetId !== entry.journalId && byId.has(targetId)) {
        inDegree.set(targetId, (inDegree.get(targetId) ?? 0) + 1)
      }
    }
  }
  const ready = entries
    .filter((entry) => (inDegree.get(entry.journalId) ?? 0) === 0)
    .sort((a, b) => compareCodePoint(a.journalId, b.journalId))
  const ordered = []
  const visited = new Set()
  while (ready.length > 0) {
    const current = ready.shift()
    if (visited.has(current.journalId)) {
      continue
    }
    visited.add(current.journalId)
    ordered.push(current)
    for (const targetId of current.supersedesIds) {
      if (!byId.has(targetId) || visited.has(targetId)) {
        continue
      }
      const nextDeg = (inDegree.get(targetId) ?? 1) - 1
      inDegree.set(targetId, nextDeg)
      if (nextDeg === 0) {
        ready.push(byId.get(targetId))
        ready.sort((a, b) => compareCodePoint(a.journalId, b.journalId))
      }
    }
  }
  return [...ordered, ...entries.filter((entry) => !visited.has(entry.journalId))]
}

export function pushSourceChangedRecoveryError(rec, state) {
  const resolvedTxDir = resolve(rec.txDir)
  if (state.reportedJournalDirs.has(resolvedTxDir)) {
    return
  }
  state.reportedJournalDirs.add(resolvedTxDir)
  if (rec.conversationId) {
    state.blockedJournalConvKeys.add(
      makeCanonicalConvKey(rec.canonicalDir, rec.conversationId, state.platform)
    )
    state.existingErrorConvIds.add(rec.conversationId)
    state.foundFilterIds.add(rec.conversationId)
  }
  state.errors.push(
    `Refusing to retire ${rec.conversationId ?? 'unknown'} from interrupted export journal (${rec.txDir}): source slot changed since canonical publication (${rec.diffs.join(', ')}). Both active slot and canonical store were preserved untouched; verify which copy is newer and re-run with --force only if the active slot should overwrite canonical.`
  )
  state.items.push({
    conversationId: rec.conversationId ?? 'unknown',
    ...(rec.slotDir ? { slotDir: rec.slotDir } : {}),
    canonicalDir: rec.canonicalDir,
    status: 'error-recovery-source-changed',
    diffs: rec.diffs,
    ...(rec.changedSlots?.length ? { changedSlots: rec.changedSlots } : {})
  })
}

/** Applies structured outcomes from `recoverAuthorizedExportJournals` onto run state without hiding any mutation. */
export function applyAuthorizedRecoveryOutcomes(outcomes, state) {
  let recovered = 0
  for (const rec of outcomes) {
    if (rec.action === 'completed-retirement') {
      state.foundFilterIds.add(rec.conversationId)
      recovered += 1
      state.items.push({
        conversationId: rec.conversationId,
        slotDir: rec.slotDir,
        canonicalDir: rec.canonicalDir,
        status: 'recovered-retirement',
        handoffPath: rec.handoffPath,
        retiredArchiveDir: rec.retiredArchiveDir,
        ...(rec.retiredSlotDirs.length > 1
          ? { retiredSlotDirs: rec.retiredSlotDirs, handoffPaths: rec.handoffPaths }
          : {})
      })
    } else if (rec.action === 'rolled-back') {
      state.warnings.push(
        `Rolled back interrupted pre-retirement export journal for ${rec.conversationId} in ${rec.canonicalDir}`
      )
    } else if (rec.action === 'cleaned-superseded') {
      state.warnings.push(
        `Cleaned up superseded interrupted export journal for ${rec.conversationId} in ${rec.canonicalDir}`
      )
    } else if (rec.action === 'superseded-by-active-journal') {
      state.reportedJournalDirs.add(resolve(rec.txDir))
    } else if (rec.action === 'out-of-scope') {
      state.reportedJournalDirs.add(resolve(rec.txDir))
      if (rec.conversationId) {
        state.blockedJournalConvKeys.add(
          makeCanonicalConvKey(rec.canonicalDir, rec.conversationId, state.platform)
        )
      }
      const scopeNote = rec.outOfScopeReasons.join(', ')
      const slotNote = rec.slotDirs.length > 0 ? rec.slotDirs.join(', ') : 'unknown'
      state.errors.push(
        `Refusing to recover out-of-scope unfinished export journal (${rec.phase}) for ${rec.conversationId ?? 'unknown'} in ${rec.canonicalDir} (outside active ${scopeNote}; slots: ${slotNote}). Re-run with the original --data-dir / --slots-dir and --id scope to recover it first.`
      )
      state.items.push({
        conversationId: rec.conversationId ?? 'unknown',
        ...(rec.slotDir ? { slotDir: rec.slotDir } : {}),
        ...(rec.slotDirs.length > 0 ? { slotDirs: rec.slotDirs } : {}),
        canonicalDir: rec.canonicalDir,
        status: 'blocked-out-of-scope-journal',
        phase: rec.phase,
        outOfScopeReasons: rec.outOfScopeReasons
      })
    } else if (rec.action === 'source-changed') {
      if (rec.canSupersedeWithForce && rec.conversationId) {
        const key = makeCanonicalConvKey(rec.canonicalDir, rec.conversationId, state.platform)
        const list = state.pendingForceSupersedeJournals.get(key) ?? []
        list.push(rec)
        state.pendingForceSupersedeJournals.set(key, list)
      } else {
        pushSourceChangedRecoveryError(rec, state)
      }
    } else if (rec.action === 'canonical-changed') {
      state.reportedJournalDirs.add(resolve(rec.txDir))
      if (rec.conversationId) {
        state.blockedJournalConvKeys.add(
          makeCanonicalConvKey(rec.canonicalDir, rec.conversationId, state.platform)
        )
        state.existingErrorConvIds.add(rec.conversationId)
        state.foundFilterIds.add(rec.conversationId)
      }
      state.errors.push(
        `Refusing to retire ${rec.conversationId ?? 'unknown'} from interrupted export journal (${rec.txDir}): canonical store ${rec.canonicalDir} changed since publication (${rec.diffs.join(', ')}). Both active slot and canonical store were preserved untouched.`
      )
      state.items.push({
        conversationId: rec.conversationId ?? 'unknown',
        ...(rec.slotDir ? { slotDir: rec.slotDir } : {}),
        canonicalDir: rec.canonicalDir,
        status: 'error-recovery-canonical-changed',
        diffs: rec.diffs
      })
    } else if (rec.action === 'pending-dry-run') {
      state.reportedJournalDirs.add(resolve(rec.txDir))
      if (rec.conversationId) {
        state.blockedJournalConvKeys.add(
          makeCanonicalConvKey(rec.canonicalDir, rec.conversationId, state.platform)
        )
        state.existingErrorConvIds.add(rec.conversationId)
        state.foundFilterIds.add(rec.conversationId)
      }
      const idNote = rec.conversationId ? ` for ${rec.conversationId}` : ''
      state.errors.push(
        `Unfinished export journal (${rec.phase}) remains in ${rec.canonicalDir}${idNote} (${rec.txDir}); re-run without --dry-run to recover before downgrading.`
      )
      state.items.push({
        conversationId: rec.conversationId ?? 'unknown',
        ...(rec.slotDir ? { slotDir: rec.slotDir } : {}),
        canonicalDir: rec.canonicalDir,
        status: 'error-unfinished-journal',
        phase: rec.phase
      })
    } else if (rec.action === 'corrupt' || rec.action === 'unknown-phase') {
      state.reportedJournalDirs.add(resolve(rec.txDir))
      if (rec.conversationId) {
        state.blockedJournalConvKeys.add(
          makeCanonicalConvKey(rec.canonicalDir, rec.conversationId, state.platform)
        )
        state.existingErrorConvIds.add(rec.conversationId)
      }
      state.errors.push(
        `Corrupt or unsupported export journal (${rec.phase}) in ${rec.canonicalDir} (${rec.txDir}); manual recovery required.`
      )
      state.items.push({
        conversationId: rec.conversationId ?? 'unknown',
        ...(rec.slotDir ? { slotDir: rec.slotDir } : {}),
        canonicalDir: rec.canonicalDir,
        status: 'error-unfinished-journal',
        phase: rec.phase
      })
    }
  }
  return recovered
}
