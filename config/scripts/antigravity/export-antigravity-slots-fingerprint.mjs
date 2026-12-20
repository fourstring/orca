// Content fingerprinting, SQLite validation, and slot-origin/marker inspection for Antigravity canonical exports.

import { createHash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const DB_SUFFIXES = ['', '-wal', '-shm', '-journal']
export const RETIRE_DB_SUFFIXES = [...DB_SUFFIXES, '.migrating']
export const CONTENT_DB_SUFFIXES = ['', '-wal', '-journal']
export const SAFE_CONV_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/
const SAFE_JOURNAL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/
export const SLOT_ORIGIN_FILE = '.orca-slot-origin.json'
export const COPY_IN_PROGRESS_FILE = '.orca-copy-in-progress.json'
export const DOWNGRADE_HANDOFFS_DIR = '.orca-downgrade-handoffs'
export const RETIRED_HANDOFFS_DIR = '.orca-retired-handoffs'
export const EXPORT_JOURNALS_DIR = '.orca-export-journals'

export const hasCode = (error, ...codes) =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  codes.includes(String(error.code))

export const statSafe = (promise) =>
  promise.catch((error) => (hasCode(error, 'ENOENT', 'ENOTDIR') ? null : Promise.reject(error)))

export const compareCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

export const isRecord = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const sameResolvedPath = (a, b, platform = process.platform) =>
  platform === 'win32'
    ? resolve(a).toLowerCase() === resolve(b).toLowerCase()
    : resolve(a) === resolve(b)

/** Excludes child brain IDs that belong to an independent conversation DB or handoff in slot/canonical. */
export async function filterOwnedChildBrainIds(
  childIds,
  { slotDir = null, canonicalDir = null, fsOps }
) {
  const owned = []
  for (const childId of childIds) {
    const probes = []
    if (slotDir) {
      probes.push(
        join(slotDir, 'conversations', `${childId}.db`),
        join(slotDir, DOWNGRADE_HANDOFFS_DIR, `${childId}.json`)
      )
    }
    if (canonicalDir) {
      probes.push(join(canonicalDir, 'conversations', `${childId}.db`))
    }
    let independent = false
    for (const probePath of probes) {
      if (await statSafe(fsOps.lstat(probePath))) {
        independent = true
        break
      }
    }
    if (!independent) {
      owned.push(childId)
    }
  }
  return owned
}

export function createDefaultFsOps() {
  return {
    lstat: fsPromises.lstat,
    stat: fsPromises.stat,
    readdir: fsPromises.readdir,
    readFile: fsPromises.readFile,
    writeFile: fsPromises.writeFile,
    copyFile: fsPromises.copyFile,
    mkdir: fsPromises.mkdir,
    mkdtemp: fsPromises.mkdtemp,
    rename: fsPromises.rename,
    rm: fsPromises.rm,
    chmod: fsPromises.chmod,
    utimes: fsPromises.utimes,
    createReadStream
  }
}

export function isSafeConversationId(id) {
  return typeof id === 'string' && SAFE_CONV_ID.test(id) && !id.startsWith('copy-')
}

export function isSafeJournalId(id) {
  return typeof id === 'string' && SAFE_JOURNAL_ID.test(id) && !id.includes('..')
}

export function isTemporarySlotFolderName(name) {
  return name.startsWith('.') || name.startsWith('copy-')
}

export async function hashFileSha256(filePath, fsOps) {
  const st = await statSafe(fsOps.lstat(filePath))
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    return null
  }
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256')
    const stream = fsOps.createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', (error) => {
      if (hasCode(error, 'ENOENT', 'ENOTDIR')) {
        resolveHash(null)
        return
      }
      rejectHash(error)
    })
    stream.on('end', () => resolveHash(hash.digest('hex')))
  })
}

export async function collectChildBrainIdsStrict(brainRoot, convId, fsOps) {
  const childIds = new Set()
  const subagentsDir = join(brainRoot, convId, '.system_generated', 'subagents')
  const subs = await fsOps
    .readdir(subagentsDir, { withFileTypes: true })
    .catch((error) => (hasCode(error, 'ENOENT', 'ENOTDIR') ? [] : Promise.reject(error)))
  for (const entry of subs) {
    if (entry.isFile() && entry.name.endsWith('.json')) {
      const id = entry.name.slice(0, -5)
      if (id !== convId && isSafeConversationId(id)) {
        childIds.add(id)
      }
    }
  }
  const swarmPath = join(brainRoot, convId, '.system_generated', 'swarm', 'members.json')
  const swarmStat = await statSafe(fsOps.lstat(swarmPath))
  if (swarmStat && !swarmStat.isSymbolicLink() && swarmStat.isFile()) {
    const swarmRaw = await fsOps.readFile(swarmPath, 'utf8')
    let parsed
    try {
      parsed = JSON.parse(swarmRaw)
    } catch (error) {
      throw new Error(`Malformed swarm members metadata at ${swarmPath}`, { cause: error })
    }
    const members = parsed && typeof parsed === 'object' ? parsed.members : null
    if (!members || typeof members !== 'object') {
      throw new Error(`Invalid swarm members metadata at ${swarmPath}`)
    }
    for (const value of Object.values(members)) {
      const id = value && typeof value === 'object' ? value.conversation_id : null
      if (typeof id === 'string' && id !== convId && isSafeConversationId(id)) {
        childIds.add(id)
      }
    }
  }
  return [...childIds].sort(compareCodePoint)
}

export async function fingerprintTreeStrict(dir, fsOps) {
  const topStat = await statSafe(fsOps.lstat(dir))
  if (!topStat || topStat.isSymbolicLink() || !topStat.isDirectory()) {
    return null
  }
  const lines = []
  const walk = async (cur, rel) => {
    const entries = (await fsOps.readdir(cur, { withFileTypes: true })).sort((a, b) =>
      compareCodePoint(a.name, b.name)
    )
    for (const e of entries) {
      const full = join(cur, e.name)
      const nextRel = rel ? `${rel}/${e.name}` : e.name
      const st = await statSafe(fsOps.lstat(full, { bigint: true }))
      if (!st || st.isSymbolicLink()) {
        continue
      }
      if (st.isDirectory()) {
        lines.push(`d:${nextRel}`)
        await walk(full, nextRel)
      } else if (st.isFile()) {
        const digest = await hashFileSha256(full, fsOps)
        lines.push(`f:${nextRel}:${st.size}:${digest ?? '-'}`)
      }
    }
  }
  await walk(dir, '')
  return lines.join('\n')
}

export async function fingerprintDbFiles(storeDir, convId, fsOps, suffixes = CONTENT_DB_SUFFIXES) {
  return (
    await Promise.all(
      suffixes.map(async (s) => {
        const digest = await hashFileSha256(
          join(storeDir, 'conversations', `${convId}.db${s}`),
          fsOps
        )
        return digest ? `${s}:${digest}` : `${s}:-`
      })
    )
  ).join('|')
}

export async function captureStoreContentFingerprint(
  storeDir,
  convId,
  fsOps,
  explicitChildIds = [],
  { excludeIndependentInDirs = null } = {}
) {
  const discovered = await collectChildBrainIdsStrict(join(storeDir, 'brain'), convId, fsOps)
  const combined = [...new Set([...discovered, ...explicitChildIds])].sort(compareCodePoint)
  const allChildIds = excludeIndependentInDirs
    ? await filterOwnedChildBrainIds(combined, {
        slotDir: excludeIndependentInDirs.slotDir ?? null,
        canonicalDir: excludeIndependentInDirs.canonicalDir ?? null,
        fsOps
      })
    : combined
  const [dbSnap, brainSnap, annotationSnap] = await Promise.all([
    fingerprintDbFiles(storeDir, convId, fsOps, CONTENT_DB_SUFFIXES),
    fingerprintTreeStrict(join(storeDir, 'brain', convId), fsOps),
    hashFileSha256(join(storeDir, 'annotations', `${convId}.pbtxt`), fsOps)
  ])
  const childBrainSnaps = {}
  for (const childId of allChildIds) {
    childBrainSnaps[childId] = await fingerprintTreeStrict(join(storeDir, 'brain', childId), fsOps)
  }
  return { dbSnap, brainSnap, childBrainSnaps, annotationSnap }
}

export function contentFingerprintsEqual(a, b) {
  if (
    a.dbSnap !== b.dbSnap ||
    a.brainSnap !== b.brainSnap ||
    a.annotationSnap !== b.annotationSnap
  ) {
    return false
  }
  const childIds = new Set([...Object.keys(a.childBrainSnaps), ...Object.keys(b.childBrainSnaps)])
  for (const id of childIds) {
    if ((a.childBrainSnaps[id] ?? null) !== (b.childBrainSnaps[id] ?? null)) {
      return false
    }
  }
  return true
}

export function describeFingerprintDiff(a, b) {
  const diffs = []
  if (a.dbSnap !== b.dbSnap) {
    diffs.push('db')
  }
  if (a.brainSnap !== b.brainSnap) {
    diffs.push('brain')
  }
  if (a.annotationSnap !== b.annotationSnap) {
    diffs.push('annotation')
  }
  const childIds = new Set([...Object.keys(a.childBrainSnaps), ...Object.keys(b.childBrainSnaps)])
  for (const id of childIds) {
    if ((a.childBrainSnaps[id] ?? null) !== (b.childBrainSnaps[id] ?? null)) {
      diffs.push(`child-brain:${id}`)
    }
  }
  return diffs
}

/** Verifies canonical DB (+ optional SQLite quick_check) and content fingerprint match `expectedFingerprint`. */
export async function verifyCanonicalMatchesFingerprint(
  canonicalDir,
  convId,
  expectedFingerprint,
  { primarySlotDir = null, childIds = null, validateSqlite = true, fsOps }
) {
  const resolvedCanonicalDir = resolve(canonicalDir)
  const effectiveChildIds = Array.isArray(childIds)
    ? childIds
    : Object.keys(expectedFingerprint?.childBrainSnaps ?? {})
  const canonDbStat = await statSafe(
    fsOps.lstat(join(resolvedCanonicalDir, 'conversations', `${convId}.db`))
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
      await validateSqliteDatabase(resolvedCanonicalDir, convId, fsOps)
    } catch (error) {
      return {
        ok: false,
        diffs: ['db:sqlite-invalid'],
        reason: error instanceof Error ? error.message : String(error)
      }
    }
  }
  const publishedFingerprint = await captureStoreContentFingerprint(
    resolvedCanonicalDir,
    convId,
    fsOps,
    effectiveChildIds,
    { excludeIndependentInDirs: { slotDir: primarySlotDir, canonicalDir: resolvedCanonicalDir } }
  )
  if (!contentFingerprintsEqual(publishedFingerprint, expectedFingerprint)) {
    const diffs = describeFingerprintDiff(publishedFingerprint, expectedFingerprint)
    return { ok: false, diffs, reason: `canonical-fingerprint-mismatch (${diffs.join(', ')})` }
  }
  return { ok: true, diffs: [] }
}

async function snapStabilityTree(dir, fsOps) {
  const top = await statSafe(fsOps.lstat(dir))
  if (!top || top.isSymbolicLink() || !top.isDirectory()) {
    return null
  }
  const lines = []
  const walk = async (cur, rel) => {
    const entries = (await fsOps.readdir(cur, { withFileTypes: true })).sort((a, b) =>
      compareCodePoint(a.name, b.name)
    )
    for (const e of entries) {
      const full = join(cur, e.name)
      const nextRel = rel ? `${rel}/${e.name}` : e.name
      const st = await statSafe(fsOps.lstat(full, { bigint: true }))
      if (!st || st.isSymbolicLink()) {
        continue
      }
      if (st.isDirectory()) {
        lines.push(`d:${nextRel}`)
        await walk(full, nextRel)
      } else if (st.isFile()) {
        lines.push(`f:${nextRel}:${st.size}:${st.mtimeNs}:${st.ino}`)
      }
    }
  }
  await walk(dir, '')
  return lines.join('\n')
}

export async function captureStoreStabilityStamp(storeDir, convId, fsOps, childIds = []) {
  const dbParts = await Promise.all(
    DB_SUFFIXES.map(async (sfx) => {
      const st = await statSafe(
        fsOps.lstat(join(storeDir, 'conversations', `${convId}.db${sfx}`), { bigint: true })
      )
      return st?.isFile() ? `${sfx}:${st.size}:${st.mtimeNs}:${st.ino}` : `${sfx}:-`
    })
  )
  const annStat = await statSafe(
    fsOps.lstat(join(storeDir, 'annotations', `${convId}.pbtxt`), { bigint: true })
  )
  const annPart = annStat?.isFile() ? `a:${annStat.size}:${annStat.mtimeNs}:${annStat.ino}` : 'a:-'
  const ownBrain = await snapStabilityTree(join(storeDir, 'brain', convId), fsOps)
  const childParts = []
  for (const childId of [...childIds].sort(compareCodePoint)) {
    childParts.push(
      `${childId}=${await snapStabilityTree(join(storeDir, 'brain', childId), fsOps)}`
    )
  }
  return JSON.stringify([dbParts.join('|'), annPart, ownBrain, childParts])
}

/** Validates a SQLite conversation DB (+ WAL/SHM/journal sidecars) via PRAGMA quick_check on an isolated scratch copy. */
export async function validateSqliteDatabase(storeDir, convId, fsOps) {
  const mainSrc = join(storeDir, 'conversations', `${convId}.db`)
  const mainStat = await statSafe(fsOps.lstat(mainSrc))
  if (!mainStat || mainStat.isSymbolicLink() || !mainStat.isFile() || mainStat.size === 0) {
    throw new Error(`Invalid or empty Antigravity SQLite database: ${mainSrc}`)
  }
  const verifyDir = await fsOps.mkdtemp(join(tmpdir(), 'orca-agy-sqlite-verify-'))
  const verifyDbPath = join(verifyDir, `${convId}.db`)
  try {
    for (const sfx of DB_SUFFIXES) {
      const src = join(storeDir, 'conversations', `${convId}.db${sfx}`)
      const st = await statSafe(fsOps.lstat(src))
      if (st && !st.isSymbolicLink() && st.isFile()) {
        await fsOps.copyFile(src, `${verifyDbPath}${sfx}`, constants.COPYFILE_EXCL)
      }
    }
    const db = new DatabaseSync(verifyDbPath)
    try {
      const rows = db.prepare('PRAGMA quick_check').all()
      const ok =
        Array.isArray(rows) &&
        rows.length === 1 &&
        rows[0] &&
        String(rows[0].quick_check).toLowerCase() === 'ok'
      if (!ok) {
        throw new Error(`SQLite PRAGMA quick_check failed for ${mainSrc}: ${JSON.stringify(rows)}`)
      }
    } finally {
      db.close()
    }
  } finally {
    await fsOps.rm(verifyDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

export async function readSlotOriginStrict(slotDir, fsOps) {
  const filePath = join(slotDir, SLOT_ORIGIN_FILE)
  let raw
  try {
    raw = await fsOps.readFile(filePath, 'utf8')
  } catch (error) {
    if (hasCode(error, 'ENOENT', 'ENOTDIR')) {
      return null
    }
    throw error
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`Malformed slot origin manifest at ${filePath}`, { cause: error })
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    typeof parsed.canonicalAppDataDir !== 'string' ||
    !parsed.canonicalAppDataDir ||
    (parsed.homeKind !== 'google-canonical' && parsed.homeKind !== 'orca-owned')
  ) {
    throw new Error(`Invalid slot origin manifest schema at ${filePath}`)
  }
  return {
    canonicalAppDataDir: resolve(parsed.canonicalAppDataDir),
    homeKind: parsed.homeKind,
    isOrcaOwnedHome: parsed.isOrcaOwnedHome === true,
    temporaryCopySlot: parsed.temporaryCopySlot === true,
    sessionId: typeof parsed.sessionId === 'string' ? parsed.sessionId : undefined,
    committedConversationIds: Array.isArray(parsed.committedConversationIds)
      ? parsed.committedConversationIds.filter((id) => typeof id === 'string')
      : []
  }
}

/** Shared slot-level eligibility check for unfinished copy/fork operations (used by both dry-run and execution). */
export async function checkSlotCopyInProgressEligibility(slotDir, fsOps) {
  const markerPath = join(slotDir, COPY_IN_PROGRESS_FILE)
  const markerStat = await statSafe(fsOps.lstat(markerPath))
  if (!markerStat) {
    return { eligible: true }
  }
  let sourceConversationId = null
  let malformed = false
  if (markerStat.isSymbolicLink() || !markerStat.isFile()) {
    malformed = true
  } else {
    try {
      const raw = await fsOps.readFile(markerPath, 'utf8')
      const parsed = JSON.parse(raw)
      if (
        isRecord(parsed) &&
        typeof parsed.sourceConversationId === 'string' &&
        parsed.sourceConversationId
      ) {
        sourceConversationId = parsed.sourceConversationId
      } else {
        malformed = true
      }
    } catch {
      malformed = true
    }
  }
  return {
    eligible: false,
    reason: 'incomplete-fork-in-progress',
    markerPath,
    sourceConversationId,
    malformed
  }
}

export async function readCopyInProgressSourceId(slotDir, fsOps) {
  const check = await checkSlotCopyInProgressEligibility(slotDir, fsOps)
  if (check.eligible) {
    return null
  }
  return check.sourceConversationId ?? '*'
}

export async function findActiveSlotArtifacts(slotDir, convId, fsOps, childIds = []) {
  const paths = [
    ...DB_SUFFIXES.map((sfx) => join(slotDir, 'conversations', `${convId}.db${sfx}`)),
    join(slotDir, 'conversations', `${convId}.db.migrating`),
    join(slotDir, 'annotations', `${convId}.pbtxt`),
    join(slotDir, 'brain', convId),
    ...childIds.map((childId) => join(slotDir, 'brain', childId))
  ]
  const present = []
  for (const candidatePath of paths) {
    if (await statSafe(fsOps.lstat(candidatePath))) {
      present.push(candidatePath)
    }
  }
  return present
}

/** Three-state classification of an uncommitted `.db.migrating` marker in a slot. */
export async function classifySlotMigrationMarker(slotDir, convId, fsOps, canonicalDir = null) {
  const markerPath = join(slotDir, 'conversations', `${convId}.db.migrating`)
  const markerStat = await statSafe(fsOps.lstat(markerPath))
  if (!markerStat) {
    return { state: 'none' }
  }
  let raw
  try {
    raw = await fsOps.readFile(markerPath, 'utf8')
  } catch (error) {
    return { state: 'unknown', reason: `marker-read-error:${error?.code ?? 'IO'}` }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { state: 'unknown', reason: 'marker-invalid-json' }
  }
  if (!isRecord(parsed) || parsed.version !== 1) {
    return { state: 'unknown', reason: 'marker-invalid-version' }
  }
  if (parsed.stage === 'staging') {
    return { state: 'unknown', reason: 'incomplete-staging' }
  }
  if (
    parsed.stage !== 'staged' ||
    typeof parsed.destDbSnap !== 'string' ||
    (typeof parsed.destBrainSnap !== 'string' && parsed.destBrainSnap !== null) ||
    (typeof parsed.destAnnotationSnap !== 'string' && parsed.destAnnotationSnap !== null)
  ) {
    return { state: 'unknown', reason: 'marker-invalid-schema' }
  }
  const dbSnap = await fingerprintDbFiles(slotDir, convId, fsOps, DB_SUFFIXES)
  const brainSnap = await fingerprintTreeStrict(join(slotDir, 'brain', convId), fsOps)
  const annotationSnap = await hashFileSha256(
    join(slotDir, 'annotations', `${convId}.pbtxt`),
    fsOps
  )
  if (
    dbSnap !== parsed.destDbSnap ||
    brainSnap !== parsed.destBrainSnap ||
    annotationSnap !== parsed.destAnnotationSnap
  ) {
    return { state: 'changed' }
  }
  const recordedChildren = isRecord(parsed.destChildBrainSnaps) ? parsed.destChildBrainSnaps : null
  const currentContent = await captureStoreContentFingerprint(
    slotDir,
    convId,
    fsOps,
    recordedChildren ? Object.keys(recordedChildren) : [],
    { excludeIndependentInDirs: { slotDir, canonicalDir } }
  )
  const currentChildKeys = Object.keys(currentContent.childBrainSnaps)
  if (!recordedChildren) {
    if (currentChildKeys.length > 0) {
      return { state: 'unknown', reason: 'child-brains-unrecorded' }
    }
    return { state: 'unchanged' }
  }
  for (const id of new Set([...Object.keys(recordedChildren), ...currentChildKeys])) {
    if ((recordedChildren[id] ?? null) !== (currentContent.childBrainSnaps[id] ?? null)) {
      return { state: 'changed' }
    }
  }
  return { state: 'unchanged' }
}
