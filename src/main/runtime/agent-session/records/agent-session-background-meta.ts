import { isAgentSessionId } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import type Database from '../../../sqlite/sync-database'
import { decodeSqliteOperationKey, decodeStrictSqliteText } from './agent-session-records-changed'
import type { StoredAgentSessionBackground } from './agent-session-tab-table'
import { hasBackgroundTable } from './agent-session-record-snapshots'
import {
  BACKGROUND_SESSIONS_LEGACY_BASELINE_META,
  BACKGROUND_SESSIONS_META,
  BACKGROUND_SESSIONS_OVERLAY_META,
  legacyBackgroundSignature,
  projectBackgroundRowsToLegacyMeta,
  readLegacyDivergence,
  readStrictBackgroundLegacyBaseline,
  replaceBackgroundRows
} from './agent-session-background-legacy-projection'

export {
  advanceCleanRecordSnapshotStamp,
  advancePublishedRecordReconciliation,
  classifyAgentSessionRecordKey,
  clearPublishedRecordReconciliation,
  collectRecordCorruption,
  consumeRecordInstallationRetryPending,
  currentRecordSnapshot,
  getRecordCorruptionSnapshot,
  hasBackgroundTable,
  inspectConservativeRowClearSuccessors,
  invalidateSqliteTableSnapshotsOnRollback,
  markPublishedRecordReconciliation,
  markRecordInstallationRetryPending,
  needsPublishedRecordReconciliation,
  readPublishedRecordReconciliation,
  readSqliteTableSnapshotStamp,
  registerSqliteRollbackCacheClearer,
  sameSqliteDbSnapshotStamp,
  seedRecordCorruptionSnapshot,
  type AgentSessionRecordCorruptionSnapshot,
  type SqliteDbSnapshotStamp,
  type SqliteTableRevGroup
} from './agent-session-record-snapshots'

export {
  BACKGROUND_SESSIONS_LEGACY_BASELINE_META,
  BACKGROUND_SESSIONS_META,
  BACKGROUND_SESSIONS_OVERLAY_META,
  legacyBackgroundSignature,
  projectBackgroundRowsToLegacyMeta,
  readStrictBackgroundLegacyBaseline
}

/** Marks `agent_session_background` active while baseline tracks last projected `background_sessions`. */
export const BACKGROUND_SESSIONS_IN_ROWS = 'background_sessions_rows'
/** TEMPORARY: marks the one-time background backfill done; delete with it after the next release. */
export const BACKGROUND_BACKFILLED_META = 'background_sessions_backfilled'

export type AgentSessionBackgroundDiff = { add: string[]; remove: string[] }

export function ensureAgentSessionBackgroundTable(db: Database.Database): void {
  db.exec(
    'CREATE TABLE IF NOT EXISTS agent_session_background (session_id TEXT PRIMARY KEY) WITHOUT ROWID'
  )
}

const readMeta = (db: Database, key: string): unknown =>
  db.prepare('SELECT value FROM agent_session_store_meta WHERE key = ?').get(key)?.value

/** Sets or, with null, removes one store meta key. */
function writeMeta(db: Database, key: string, value: string | null): void {
  const sql =
    value === null
      ? 'DELETE FROM agent_session_store_meta WHERE key = ?1'
      : 'INSERT OR REPLACE INTO agent_session_store_meta (key, value) VALUES (?1, ?2)'
  db.prepare(sql).run(...(value === null ? [key] : [key, value]))
}

export function usesBackgroundRows(db: Database): boolean {
  return readMeta(db, BACKGROUND_SESSIONS_IN_ROWS) !== undefined && hasBackgroundTable(db)
}

function readLegacyBackgroundSessionIds(db: Database): string[] {
  const value = readMeta(db, BACKGROUND_SESSIONS_META)
  try {
    const ids: unknown = typeof value === 'string' ? JSON.parse(value) : []
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

function readReadableOverlayIds(db: Database): string[] {
  if (readMeta(db, BACKGROUND_SESSIONS_OVERLAY_META) === undefined) {
    return []
  }
  const overlay = readStrictBackgroundArrayKey(db, BACKGROUND_SESSIONS_OVERLAY_META)
  return overlay.unreadable ? [] : overlay.ids
}

/** Reconciles intervening 0.6.0 edits (additions and removals) from `background_sessions` into row storage. */
export function reconcileLegacyBackgroundIntoRows(db: Database): boolean {
  const { diverged, legacyIds } = readLegacyDivergence(db)
  if (!diverged) {
    return false
  }
  const overlayIds = readReadableOverlayIds(db)
  const merged = overlayIds.length > 0 ? [...new Set([...legacyIds, ...overlayIds])] : legacyIds
  replaceBackgroundRows(db, merged)
  return true
}

export function hasAgentSessionBackgroundId(db: Database.Database, sessionId: string): boolean {
  if (usesBackgroundRows(db)) {
    const { diverged, legacyIds } = readLegacyDivergence(db)
    if (diverged) {
      return legacyIds.includes(sessionId) || readReadableOverlayIds(db).includes(sessionId)
    }
    return (
      db
        .prepare('SELECT 1 AS present FROM agent_session_background WHERE session_id = ?')
        .get(sessionId) !== undefined || readReadableOverlayIds(db).includes(sessionId)
    )
  }
  return (
    readLegacyBackgroundSessionIds(db).includes(sessionId) ||
    readReadableOverlayIds(db).includes(sessionId)
  )
}

export function readAgentSessionBackgroundMeta(db: Database): StoredAgentSessionBackground {
  let baseIds: string[]
  if (usesBackgroundRows(db)) {
    const { diverged, legacyIds } = readLegacyDivergence(db)
    baseIds = diverged
      ? legacyIds
      : db
          .prepare('SELECT session_id FROM agent_session_background')
          .all()
          .map((row) => String(row.session_id))
  } else {
    baseIds = readLegacyBackgroundSessionIds(db)
  }
  const overlayIds = readReadableOverlayIds(db)
  const ids = overlayIds.length > 0 ? [...new Set([...baseIds, ...overlayIds])] : baseIds
  return { ids, backfilled: readMeta(db, BACKGROUND_BACKFILLED_META) !== undefined }
}

/** Most tab writes keep the background list (`background: null`); those writes skip it. */
export function writeAgentSessionBackgroundMeta(
  db: Database,
  write: {
    background: AgentSessionBackgroundDiff | null
    backgroundBackfilled: boolean
    preserveLegacyProjection?: boolean
  }
): void {
  if (write.background) {
    if (!hasBackgroundTable(db)) {
      ensureAgentSessionBackgroundTable(db)
    }
    const insert = db.prepare(
      'INSERT OR IGNORE INTO agent_session_background (session_id) VALUES (?)'
    )
    if (readMeta(db, BACKGROUND_SESSIONS_IN_ROWS) === undefined) {
      readLegacyBackgroundSessionIds(db).forEach((id) => insert.run(id))
      writeMeta(db, BACKGROUND_SESSIONS_IN_ROWS, '1')
    } else {
      reconcileLegacyBackgroundIntoRows(db)
    }
    // Reconcile any readable residual overlay into rows even when already in row mode before removals apply.
    for (const id of readReadableOverlayIds(db)) {
      insert.run(id)
    }
    write.background.add.forEach((id) => insert.run(id))
    if (write.background.remove.length > 0) {
      const remove = db.prepare('DELETE FROM agent_session_background WHERE session_id = ?')
      write.background.remove.forEach((id) => remove.run(id))
    }
    projectBackgroundRowsToLegacyMeta(db, {
      preserveLegacyProjection: write.preserveLegacyProjection
    })
  }
  if (write.backgroundBackfilled) {
    writeMeta(db, BACKGROUND_BACKFILLED_META, '1')
  }
}

const EXACT_META_SQL =
  "SELECT 1 AS present FROM agent_session_store_meta WHERE key = ?1 AND typeof(key) = 'text' AND CAST(key AS BLOB) = CAST(?1 AS BLOB) AND typeof(value) = 'text' AND CAST(value AS BLOB) = CAST('1' AS BLOB)"

const MALFORMED_META_SQL =
  "SELECT 1 AS present FROM agent_session_store_meta WHERE key IN (?1, ?2) AND NOT (typeof(key) = 'text' AND CAST(key AS BLOB) = CAST(?1 AS BLOB) AND typeof(value) = 'text' AND CAST(value AS BLOB) = CAST('1' AS BLOB)) LIMIT 1"

const MALFORMED_BACKGROUND_META_SQL = `typeof(key) != 'text' OR typeof(value) != 'text'
  OR instr(CAST(value AS BLOB), X'00') > 0 OR NOT json_valid(value) OR json_type(value) != 'array'
  OR EXISTS (SELECT 1 FROM json_tree(value) WHERE typeof(key) = 'text' GROUP BY parent, key HAVING COUNT(*) > 1 OR MAX(instr(CAST(key AS BLOB), X'00')) > 0)
  OR EXISTS (SELECT 1 FROM json_each(value) WHERE type != 'text' OR instr(CAST(value AS BLOB), X'00') > 0)`

export const hasExactAgentSessionStoreMetaKey = (db: Database, key: string): boolean =>
  db.prepare(EXACT_META_SQL).get(key) !== undefined

export const hasMalformedAgentSessionStoreMetaKey = (db: Database, key: string): boolean =>
  db.prepare(MALFORMED_META_SQL).get(key, Buffer.from(key, 'utf8')) !== undefined

export function readStrictBackgroundArrayKey(db: Database, key: string) {
  const sql = `SELECT CAST(value AS BLOB) AS value_blob, CASE WHEN (${MALFORMED_BACKGROUND_META_SQL}) THEN 1 ELSE 0 END AS malformed
       FROM agent_session_store_meta WHERE key IN (?, ?)`
  const rows = db.prepare(sql).all(key, Buffer.from(key, 'utf8'))
  if (rows.length === 0) {
    return { present: false, ids: [], raw: null, unreadable: false }
  }
  const unreadable = { present: true, ids: [], raw: null, unreadable: true }
  const raw =
    rows.length === 1 && Number(rows[0].malformed) !== 1
      ? decodeSqliteOperationKey(rows[0].value_blob)
      : null
  try {
    const parsed: unknown = raw !== null ? JSON.parse(raw) : null
    return Array.isArray(parsed) && parsed.every(isAgentSessionId)
      ? { present: true, ids: parsed, raw, unreadable: false }
      : unreadable
  } catch {
    return unreadable
  }
}

export function inspectStrictBackgroundLegacyState(db: Database) {
  const primary = readStrictBackgroundArrayKey(db, BACKGROUND_SESSIONS_META)
  const overlay = readStrictBackgroundArrayKey(db, BACKGROUND_SESSIONS_OVERLAY_META)
  const baseline = readStrictBackgroundLegacyBaseline(db)
  const legacyDiverged =
    baseline.present &&
    !baseline.unreadable &&
    !primary.unreadable &&
    legacyBackgroundSignature(primary.present ? primary.raw : null) !== baseline.signature
  return { primary, overlay, baseline, legacyDiverged }
}

const STRICT_BACKGROUND_ROW_SQL =
  "SELECT 1 AS present FROM agent_session_background WHERE session_id = ?1 AND typeof(session_id) = 'text' AND CAST(session_id AS BLOB) = CAST(?1 AS BLOB) LIMIT 1"

export const hasStrictAgentSessionBackgroundRow = (db: Database, sessionId: string): boolean =>
  db.prepare(STRICT_BACKGROUND_ROW_SQL).get(sessionId) !== undefined

export function scanStrictAgentSessionBackgroundRows(db: Database) {
  const sql =
    'SELECT typeof(session_id) AS id_type, CAST(session_id AS BLOB) AS id_blob FROM agent_session_background'
  const ids: string[] = []
  let hasUnreadableEntries = false
  for (const row of db.prepare(sql).all()) {
    const id = decodeStrictSqliteText(row.id_type, row.id_blob)
    if (id !== null && isAgentSessionId(id)) {
      ids.push(id)
    } else {
      hasUnreadableEntries = true
    }
  }
  return { ids, hasUnreadableEntries }
}

export function readStrictAgentSessionBackgroundMeta(
  db: Database
): StoredAgentSessionBackground & { hasUnreadableEntries: boolean } {
  const backfilled = hasExactAgentSessionStoreMetaKey(db, BACKGROUND_BACKFILLED_META)
  const malformedRowsKey = hasMalformedAgentSessionStoreMetaKey(db, BACKGROUND_SESSIONS_IN_ROWS)
  const hasRowsKey = hasExactAgentSessionStoreMetaKey(db, BACKGROUND_SESSIONS_IN_ROWS)
  const bgTableExists = hasBackgroundTable(db)
  const { primary, overlay, baseline, legacyDiverged } = inspectStrictBackgroundLegacyState(db)
  if (hasRowsKey && bgTableExists) {
    const scanned = scanStrictAgentSessionBackgroundRows(db)
    const baseIds = legacyDiverged ? primary.ids : scanned.ids
    const ids = overlay.ids.length ? [...new Set([...baseIds, ...overlay.ids])] : baseIds
    return {
      ids,
      backfilled,
      hasUnreadableEntries:
        malformedRowsKey ||
        scanned.hasUnreadableEntries ||
        baseline.unreadable ||
        primary.unreadable ||
        overlay.unreadable
    }
  }
  const ids = primary.unreadable
    ? overlay.ids
    : overlay.ids.length
      ? [...new Set([...primary.ids, ...overlay.ids])]
      : primary.ids
  const unexpectedTableRows =
    bgTableExists &&
    db.prepare('SELECT 1 AS present FROM agent_session_background LIMIT 1').get() !== undefined
  return {
    ids,
    backfilled,
    hasUnreadableEntries:
      malformedRowsKey ||
      (hasRowsKey && !bgTableExists) ||
      baseline.unreadable ||
      primary.unreadable ||
      overlay.unreadable ||
      unexpectedTableRows
  }
}
