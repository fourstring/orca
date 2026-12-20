// Atomic JSON writes, downgrade handoff manifest parsing, and pre-retirement source manifest verification.

import { randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import {
  DOWNGRADE_HANDOFFS_DIR,
  EXPORT_JOURNALS_DIR,
  RETIRE_DB_SUFFIXES,
  collectChildBrainIdsStrict,
  compareCodePoint,
  contentFingerprintsEqual,
  filterOwnedChildBrainIds,
  findActiveSlotArtifacts,
  fingerprintTreeStrict,
  hashFileSha256,
  isRecord,
  isSafeConversationId,
  isSafeJournalId,
  sameResolvedPath,
  statSafe,
  verifyCanonicalMatchesFingerprint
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

function parseOptionalSafeJournalId(value) {
  if (value === undefined) {
    return undefined
  }
  return isSafeJournalId(value) ? value : null
}

function parseOptionalJournalIdList(value) {
  if (value === undefined) {
    return undefined
  }
  if (!Array.isArray(value) || !value.every((entry) => isSafeJournalId(entry))) {
    return null
  }
  return [...new Set(value)].sort(compareCodePoint)
}

export function getJournalSupersedesIds(journal) {
  const parsed = parseOptionalJournalIdList(journal?.supersedesJournalIds)
  return Array.isArray(parsed) ? parsed : []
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
  const transactionId = isRecord(parsed) ? parseOptionalSafeJournalId(parsed.transactionId) : null
  const supersedesJournalIds = isRecord(parsed)
    ? parseOptionalJournalIdList(parsed.supersedesJournalIds)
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
    consumedBySlotDir === null ||
    transactionId === null ||
    supersedesJournalIds === null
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
    ...(consumedBySlotDir !== undefined ? { consumedBySlotDir: resolve(consumedBySlotDir) } : {}),
    ...(transactionId !== undefined ? { transactionId } : {}),
    ...(supersedesJournalIds !== undefined ? { supersedesJournalIds } : {})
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

export async function removeSupersededJournalDirs(
  canonicalDir,
  supersedesJournalIds,
  selfTxDir,
  fsOps,
  platform = process.platform
) {
  const removed = []
  const journalsRoot = join(resolve(canonicalDir), EXPORT_JOURNALS_DIR)
  for (const oldId of supersedesJournalIds) {
    if (!isSafeJournalId(oldId)) {
      continue
    }
    const oldTxDir = resolve(join(journalsRoot, oldId))
    if (selfTxDir && sameResolvedPath(oldTxDir, selfTxDir, platform)) {
      continue
    }
    if (!(await statSafe(fsOps.lstat(oldTxDir)))) {
      continue
    }
    await fsOps.rm(oldTxDir, { recursive: true, force: true })
    if (await statSafe(fsOps.lstat(oldTxDir))) {
      throw new Error(`Failed to remove superseded export journal directory ${oldTxDir}`)
    }
    removed.push(oldTxDir)
  }
  return removed
}

async function verifySlotHasMatchingRetiredHandoff(
  slotDir,
  { convId, canonicalDir, expectedFingerprint, childIds, requiredSupersededId, platform, fsOps }
) {
  const handoffPath = join(slotDir, DOWNGRADE_HANDOFFS_DIR, `${convId}.json`)
  let handoff
  try {
    handoff = await readDowngradeHandoffStrict(handoffPath, convId, fsOps, platform)
  } catch {
    return null
  }
  if (
    handoff.state !== 'handed-off-to-canonical' ||
    !sameResolvedPath(handoff.canonicalAppDataDir, canonicalDir, platform) ||
    (expectedFingerprint &&
      !contentFingerprintsEqual(handoff.exportedFingerprint, expectedFingerprint)) ||
    (requiredSupersededId && !handoff.supersedesJournalIds?.includes(requiredSupersededId))
  ) {
    return null
  }
  const effectiveChildIds =
    childIds ?? Object.keys(handoff.exportedFingerprint.childBrainSnaps ?? {})
  const remaining = await findActiveSlotArtifacts(slotDir, convId, fsOps, effectiveChildIds)
  return remaining.length === 0 ? handoff : null
}

/** Verifies a committed journal whose canonical + handoff state matches before cleaning up its superseded journals. */
export async function verifyCommittedJournalSupersession(
  journal,
  { dryRun = false, platform = process.platform, fsOps }
) {
  const convId = journal?.conversationId
  const canonicalDir =
    typeof journal?.canonicalDir === 'string' ? resolve(journal.canonicalDir) : null
  const retireSlots = Array.isArray(journal?.retireSlots) ? journal.retireSlots : []
  if (
    !isSafeConversationId(convId) ||
    !canonicalDir ||
    !journal.expectedFingerprint ||
    retireSlots.length === 0
  ) {
    return false
  }
  const primarySlotDir =
    typeof journal.slotDir === 'string' ? resolve(journal.slotDir) : resolve(retireSlots[0].slotDir)
  const childIds = Array.isArray(journal.childBrainIds)
    ? journal.childBrainIds
    : Object.keys(journal.expectedFingerprint.childBrainSnaps ?? {})
  const canonCheck = await verifyCanonicalMatchesFingerprint(
    canonicalDir,
    convId,
    journal.expectedFingerprint,
    { primarySlotDir, childIds, validateSqlite: !dryRun, fsOps }
  )
  if (!canonCheck.ok) {
    return false
  }
  for (const entry of retireSlots) {
    const slotChildIds = Array.isArray(entry.childBrainIds) ? entry.childBrainIds : childIds
    const verified = await verifySlotHasMatchingRetiredHandoff(resolve(entry.slotDir), {
      convId,
      canonicalDir,
      expectedFingerprint: journal.expectedFingerprint,
      childIds: slotChildIds,
      platform,
      fsOps
    })
    if (!verified) {
      return false
    }
  }
  return true
}

/** Verifies committed slot handoffs durably supersede an old journal when the newer journal was already removed. */
export async function verifyHandoffsSupersedeJournal(
  oldEntry,
  { isSlotInScope, dryRun = false, platform = process.platform, fsOps }
) {
  if (!isSafeConversationId(oldEntry.convId) || oldEntry.slotDirs.length === 0) {
    return false
  }
  let expectedFp = null
  let expectedTxId = null
  let primarySlotDir = oldEntry.primarySlotDir
  const queue = oldEntry.slotDirs.map((dir) => resolve(dir))
  const verifiedDirs = new Set()
  while (queue.length > 0) {
    const slotDir = queue.shift()
    const key = platform === 'win32' ? slotDir.toLowerCase() : slotDir
    if (verifiedDirs.has(key)) {
      continue
    }
    if (!isSlotInScope(slotDir)) {
      return false
    }
    const handoff = await verifySlotHasMatchingRetiredHandoff(slotDir, {
      convId: oldEntry.convId,
      canonicalDir: oldEntry.canonicalDir,
      expectedFingerprint: expectedFp,
      requiredSupersededId: oldEntry.journalId,
      platform,
      fsOps
    })
    if (!handoff?.transactionId || (expectedTxId && handoff.transactionId !== expectedTxId)) {
      return false
    }
    verifiedDirs.add(key)
    expectedFp ??= handoff.exportedFingerprint
    expectedTxId ??= handoff.transactionId
    primarySlotDir ??= handoff.primarySlotDir ?? slotDir
    for (const relDir of handoff.relatedSlotDirs ?? []) {
      queue.push(resolve(relDir))
    }
  }
  if (!expectedFp) {
    return false
  }
  const canonCheck = await verifyCanonicalMatchesFingerprint(
    oldEntry.canonicalDir,
    oldEntry.convId,
    expectedFp,
    {
      primarySlotDir,
      childIds: Object.keys(expectedFp.childBrainSnaps ?? {}),
      validateSqlite: !dryRun,
      fsOps
    }
  )
  return canonCheck.ok
}

export function collectTransitiveSupersedesIds(rootEntry, retiringById) {
  const seen = new Set()
  const stack = [...rootEntry.supersedesIds]
  while (stack.length > 0) {
    const id = stack.pop()
    if (!id || id === rootEntry.journalId || seen.has(id)) {
      continue
    }
    seen.add(id)
    for (const nextId of retiringById.get(id)?.supersedesIds ?? []) {
      if (!seen.has(nextId)) {
        stack.push(nextId)
      }
    }
  }
  return [...seen].sort(compareCodePoint)
}

export async function filterEligibleSupersededRetiring(
  witnessEntry,
  retiringById,
  handledIds,
  platform,
  fsOps
) {
  const eligible = []
  for (const oldId of collectTransitiveSupersedesIds(witnessEntry, retiringById)) {
    const oldEntry = handledIds.has(oldId) ? null : retiringById.get(oldId)
    if (
      !oldEntry ||
      !oldEntry.slotDirs.every((dir) =>
        witnessEntry.slotDirs.some((wDir) => sameResolvedPath(wDir, dir, platform))
      )
    ) {
      continue
    }
    const retireSlots = Array.isArray(oldEntry.journal.retireSlots)
      ? oldEntry.journal.retireSlots
      : []
    if (!(await hasAnyArchivedFilesInRetireSlots(retireSlots, fsOps))) {
      eligible.push(oldEntry)
    }
  }
  return eligible
}
