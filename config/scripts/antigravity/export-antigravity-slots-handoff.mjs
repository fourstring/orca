// Atomic JSON writes, downgrade handoff manifest parsing, and pre-retirement source manifest verification.

import { randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import {
  RETIRE_DB_SUFFIXES,
  collectChildBrainIdsStrict,
  compareCodePoint,
  filterOwnedChildBrainIds,
  fingerprintTreeStrict,
  hashFileSha256,
  isRecord,
  isSafeConversationId,
  sameResolvedPath,
  statSafe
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

function parseContentFingerprintStrict(value) {
  if (!isRecord(value)) {
    return null
  }
  if (
    typeof value.dbSnap !== 'string' ||
    (typeof value.brainSnap !== 'string' && value.brainSnap !== null) ||
    (typeof value.annotationSnap !== 'string' && value.annotationSnap !== null) ||
    !isRecord(value.childBrainSnaps)
  ) {
    return null
  }
  const childBrainSnaps = {}
  for (const [key, entry] of Object.entries(value.childBrainSnaps)) {
    if (!isSafeConversationId(key) || (typeof entry !== 'string' && entry !== null)) {
      return null
    }
    childBrainSnaps[key] = entry
  }
  return {
    dbSnap: value.dbSnap,
    brainSnap: value.brainSnap,
    childBrainSnaps,
    annotationSnap: value.annotationSnap
  }
}

function parseOptionalNonEmptyString(value) {
  if (value === undefined) {
    return undefined
  }
  return typeof value === 'string' && value.length > 0 ? value : null
}

function parseOptionalSlotDirList(value) {
  if (value === undefined) {
    return undefined
  }
  if (
    !Array.isArray(value) ||
    !value.every((entry) => typeof entry === 'string' && entry.length > 0)
  ) {
    return null
  }
  return value.map((entry) => resolve(entry))
}

export async function readDowngradeHandoffStrict(
  filePath,
  expectedConvId,
  fsOps,
  platform = process.platform
) {
  const raw = await fsOps.readFile(filePath, 'utf8')
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`Malformed downgrade handoff manifest at ${filePath}`, { cause: error })
  }
  const exportedFingerprint = isRecord(parsed)
    ? parseContentFingerprintStrict(parsed.exportedFingerprint)
    : null
  const convIdMatches = expectedConvId
    ? parsed?.conversationId === expectedConvId
    : isSafeConversationId(parsed?.conversationId)
  const state =
    parsed?.state === 'handed-off-to-canonical' || parsed?.state === 'superseded-by-sibling'
      ? parsed.state
      : null
  const handoffGroupId = isRecord(parsed)
    ? parseOptionalNonEmptyString(parsed.handoffGroupId)
    : null
  const primarySlotDir = isRecord(parsed)
    ? parseOptionalNonEmptyString(parsed.primarySlotDir)
    : null
  const relatedSlotDirs = isRecord(parsed) ? parseOptionalSlotDirList(parsed.relatedSlotDirs) : null
  const consumedAt = isRecord(parsed) ? parseOptionalNonEmptyString(parsed.consumedAt) : null
  const consumedBySlotDir = isRecord(parsed)
    ? parseOptionalNonEmptyString(parsed.consumedBySlotDir)
    : null
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    !state ||
    !convIdMatches ||
    typeof parsed.canonicalAppDataDir !== 'string' ||
    !parsed.canonicalAppDataDir ||
    typeof parsed.slotDir !== 'string' ||
    !parsed.slotDir ||
    typeof parsed.handedOffAt !== 'string' ||
    typeof parsed.retiredArchiveDir !== 'string' ||
    !parsed.retiredArchiveDir ||
    !exportedFingerprint ||
    handoffGroupId === null ||
    primarySlotDir === null ||
    relatedSlotDirs === null ||
    consumedAt === null ||
    consumedBySlotDir === null
  ) {
    throw new Error(`Invalid downgrade handoff manifest schema at ${filePath}`)
  }
  const resolvedSlotDir = resolve(parsed.slotDir)
  if (state === 'superseded-by-sibling') {
    if (
      !handoffGroupId ||
      !consumedAt ||
      !consumedBySlotDir ||
      !relatedSlotDirs ||
      relatedSlotDirs.length < 2 ||
      sameResolvedPath(consumedBySlotDir, resolvedSlotDir, platform) ||
      !relatedSlotDirs.some((dir) => sameResolvedPath(dir, resolvedSlotDir, platform)) ||
      !relatedSlotDirs.some((dir) => sameResolvedPath(dir, consumedBySlotDir, platform))
    ) {
      throw new Error(`Invalid downgrade handoff manifest schema at ${filePath}`)
    }
  }
  return {
    version: 1,
    state,
    conversationId: parsed.conversationId,
    canonicalAppDataDir: resolve(parsed.canonicalAppDataDir),
    slotDir: resolvedSlotDir,
    handedOffAt: parsed.handedOffAt,
    retiredArchiveDir: resolve(parsed.retiredArchiveDir),
    exportedFingerprint,
    ...(handoffGroupId !== undefined ? { handoffGroupId } : {}),
    ...(primarySlotDir !== undefined ? { primarySlotDir: resolve(primarySlotDir) } : {}),
    ...(relatedSlotDirs !== undefined ? { relatedSlotDirs } : {}),
    ...(consumedAt !== undefined ? { consumedAt } : {}),
    ...(consumedBySlotDir !== undefined ? { consumedBySlotDir: resolve(consumedBySlotDir) } : {})
  }
}

/** Captures per-file and per-directory pre-retirement source fingerprints for one slot. */
export async function captureSlotSourceManifest(slotDir, convId, fsOps, ownedChildIds = []) {
  const files = {}
  for (const sfx of RETIRE_DB_SUFFIXES) {
    const rel = `conversations/${convId}.db${sfx}`
    files[rel] = await hashFileSha256(join(slotDir, 'conversations', `${convId}.db${sfx}`), fsOps)
  }
  files[`annotations/${convId}.pbtxt`] = await hashFileSha256(
    join(slotDir, 'annotations', `${convId}.pbtxt`),
    fsOps
  )
  const dirs = {}
  dirs[`brain/${convId}`] = await fingerprintTreeStrict(join(slotDir, 'brain', convId), fsOps)
  const sortedChildIds = [...new Set(ownedChildIds)].sort(compareCodePoint)
  for (const childId of sortedChildIds) {
    dirs[`brain/${childId}`] = await fingerprintTreeStrict(join(slotDir, 'brain', childId), fsOps)
  }
  return { files, dirs, childBrainIds: sortedChildIds }
}

export function parseSlotSourceManifestStrict(value, convId) {
  if (!isRecord(value) || !isRecord(value.files) || !isRecord(value.dirs)) {
    return null
  }
  if (
    !Array.isArray(value.childBrainIds) ||
    !value.childBrainIds.every((id) => isSafeConversationId(id))
  ) {
    return null
  }
  const requiredFiles = [
    ...RETIRE_DB_SUFFIXES.map((sfx) => `conversations/${convId}.db${sfx}`),
    `annotations/${convId}.pbtxt`
  ]
  const files = {}
  for (const rel of requiredFiles) {
    if (!Object.hasOwn(value.files, rel)) {
      return null
    }
    const entry = value.files[rel]
    if (typeof entry !== 'string' && entry !== null) {
      return null
    }
    files[rel] = entry
  }
  const requiredDirs = [`brain/${convId}`, ...value.childBrainIds.map((id) => `brain/${id}`)]
  const dirs = {}
  for (const rel of requiredDirs) {
    if (!Object.hasOwn(value.dirs, rel)) {
      return null
    }
    const entry = value.dirs[rel]
    if (typeof entry !== 'string' && entry !== null) {
      return null
    }
    dirs[rel] = entry
  }
  return { files, dirs, childBrainIds: [...value.childBrainIds].sort(compareCodePoint) }
}

async function inspectManifestPath(targetPath, kind, fsOps) {
  const st = await statSafe(fsOps.lstat(targetPath))
  if (!st) {
    return { state: 'absent', value: null }
  }
  if (st.isSymbolicLink()) {
    return { state: 'unexpected-type', value: 'symlink' }
  }
  if (kind === 'file') {
    if (!st.isFile()) {
      return { state: 'unexpected-type', value: 'not-file' }
    }
    return { state: 'present', value: await hashFileSha256(targetPath, fsOps) }
  }
  if (!st.isDirectory()) {
    return { state: 'unexpected-type', value: 'not-dir' }
  }
  return { state: 'present', value: await fingerprintTreeStrict(targetPath, fsOps) }
}

function checkManifestArtifactPair(rel, expectedValue, active, archived) {
  if (active.state === 'unexpected-type' || archived.state === 'unexpected-type') {
    return `${rel}:unexpected-type`
  }
  if (expectedValue === null) {
    if (active.state === 'present') {
      return `${rel}:added-in-active`
    }
    if (archived.state === 'present') {
      return `${rel}:unexpected-in-archive`
    }
    return null
  }
  if (active.state === 'present' && active.value !== expectedValue) {
    return `${rel}:modified-in-active`
  }
  if (archived.state === 'present' && archived.value !== expectedValue) {
    return `${rel}:modified-in-archive`
  }
  if (active.state === 'absent' && archived.state === 'absent') {
    return `${rel}:missing-from-active-and-archive`
  }
  return null
}

/** Jointly verifies active slot files + already-retired archives reconstruct the exact recorded generation for every slot. */
export async function verifyRetireSlotsMatchSourceManifest(journal, fsOps) {
  const convId = journal.conversationId
  const canonicalDir = resolve(journal.canonicalDir)
  const retireSlots = Array.isArray(journal.retireSlots) ? journal.retireSlots : []
  const diffs = []
  const changedSlots = []

  for (const entry of retireSlots) {
    const slotDir = resolve(entry.slotDir)
    const retiredArchiveDir = resolve(entry.retiredArchiveDir)
    const manifest = parseSlotSourceManifestStrict(entry.sourceManifest, convId)
    const slotDiffs = []
    if (!manifest) {
      slotDiffs.push('sourceManifest:missing-or-invalid')
    } else {
      for (const [rel, expectedValue] of Object.entries(manifest.files)) {
        const active = await inspectManifestPath(join(slotDir, ...rel.split('/')), 'file', fsOps)
        const archived = await inspectManifestPath(
          join(retiredArchiveDir, ...rel.split('/')),
          'file',
          fsOps
        )
        const mismatch = checkManifestArtifactPair(rel, expectedValue, active, archived)
        if (mismatch) {
          slotDiffs.push(mismatch)
        }
      }
      for (const [rel, expectedValue] of Object.entries(manifest.dirs)) {
        const active = await inspectManifestPath(join(slotDir, ...rel.split('/')), 'dir', fsOps)
        const archived = await inspectManifestPath(
          join(retiredArchiveDir, ...rel.split('/')),
          'dir',
          fsOps
        )
        const mismatch = checkManifestArtifactPair(rel, expectedValue, active, archived)
        if (mismatch) {
          slotDiffs.push(mismatch)
        }
      }
      try {
        const rawChildren = await collectChildBrainIdsStrict(join(slotDir, 'brain'), convId, fsOps)
        const ownedChildren = await filterOwnedChildBrainIds(rawChildren, {
          slotDir,
          canonicalDir,
          fsOps
        })
        for (const childId of ownedChildren) {
          if (
            !manifest.childBrainIds.includes(childId) &&
            (await statSafe(fsOps.lstat(join(slotDir, 'brain', childId))))
          ) {
            slotDiffs.push(`brain/${childId}:added-child-brain`)
          }
        }
      } catch {
        slotDiffs.push(`brain/${convId}:unreadable-child-metadata`)
      }
    }
    if (slotDiffs.length > 0) {
      changedSlots.push(slotDir)
      for (const diff of slotDiffs) {
        diffs.push(retireSlots.length > 1 ? `${slotDir}:${diff}` : diff)
      }
    }
  }
  return { ok: diffs.length === 0, diffs, changedSlots }
}

async function dirContainsAnyFile(dirPath, fsOps) {
  const st = await statSafe(fsOps.lstat(dirPath))
  if (!st) {
    return false
  }
  if (st.isSymbolicLink() || st.isFile() || !st.isDirectory()) {
    return true
  }
  const entries = await fsOps.readdir(dirPath, { withFileTypes: true })
  for (const entry of entries) {
    if (await dirContainsAnyFile(join(dirPath, entry.name), fsOps)) {
      return true
    }
  }
  return false
}

export async function hasAnyArchivedFilesInRetireSlots(retireSlots, fsOps) {
  for (const entry of retireSlots) {
    if (
      typeof entry?.retiredArchiveDir === 'string' &&
      (await dirContainsAnyFile(resolve(entry.retiredArchiveDir), fsOps))
    ) {
      return true
    }
  }
  return false
}

export const makeCanonicalConvKey = (homeDir, convId, platform = process.platform) =>
  `${platform === 'win32' ? resolve(homeDir).toLowerCase() : resolve(homeDir)}\0${convId}`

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
