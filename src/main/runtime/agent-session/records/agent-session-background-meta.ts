import { isAgentSessionId } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import { onSyncDatabaseRollback, type default as Database } from '../../../sqlite/sync-database'
import type { SqliteRow } from '../../../sqlite/sqlite-statement'
import {
  AMBIGUOUS_AGENT_SESSION_RECORD_SQL,
  decodeSqliteOperationKey
} from './agent-session-records-changed'
import type { StoredAgentSessionBackground } from './agent-session-tab-table'

/** A JSON list of open chats with no tab; older builds ignore it. */
export const BACKGROUND_SESSIONS_META = 'background_sessions'
export const BACKGROUND_SESSIONS_OVERLAY_META = 'background_sessions_overlay'
/** TEMPORARY: marks the one-time background backfill done; delete with it after the next release. */
export const BACKGROUND_BACKFILLED_META = 'background_sessions_backfilled'

const readMeta = (db: Database.Database, key: string): unknown =>
  db.prepare('SELECT value FROM agent_session_store_meta WHERE key = ?').get(key)?.value

/** Sets or, with null, removes one store meta key. */
function writeMeta(db: Database.Database, key: string, value: string | null): void {
  const sql =
    value === null
      ? 'DELETE FROM agent_session_store_meta WHERE key = ?1'
      : 'INSERT OR REPLACE INTO agent_session_store_meta (key, value) VALUES (?1, ?2)'
  db.prepare(sql).run(...(value === null ? [key] : [key, value]))
}

function readBackgroundSessionIds(db: Database.Database): string[] {
  const value = readMeta(db, BACKGROUND_SESSIONS_META)
  try {
    const ids: unknown = typeof value === 'string' ? JSON.parse(value) : []
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

export const readAgentSessionBackgroundMeta = (
  db: Database.Database
): StoredAgentSessionBackground => ({
  ids: readBackgroundSessionIds(db),
  backfilled: readMeta(db, BACKGROUND_BACKFILLED_META) !== undefined
})

/** Most tab writes keep the background list (`background: null`); those writes skip it. */
export function writeAgentSessionBackgroundMeta(
  db: Database.Database,
  write: { background: string[] | null; backgroundBackfilled: boolean }
): void {
  if (write.background) {
    writeMeta(
      db,
      BACKGROUND_SESSIONS_META,
      write.background.length > 0 ? JSON.stringify(write.background) : null
    )
  }
  if (write.backgroundBackfilled) {
    writeMeta(db, BACKGROUND_BACKFILLED_META, '1')
  }
}

export type SqliteTableRevGroup = 'tabs' | 'records' | 'operations'
export type SqliteDbSnapshotStamp = {
  dataVersion: number
  rev: number
  tracked: boolean
  rollbackEpoch: number
}

const SQLITE_REV_TABLES: Record<SqliteTableRevGroup, readonly string[]> = {
  tabs: ['agent_session_tabs', 'agent_session_store_meta'],
  records: ['agent_session_records'],
  operations: ['agent_session_operations']
}
const dbRollbackEpochs = new WeakMap<Database.Database, number>()
const rollbackCacheClearers = new Set<(db: Database.Database) => void>()

export const registerSqliteRollbackCacheClearer = (
  clearer: (db: Database.Database) => void
): void => {
  rollbackCacheClearers.add(clearer)
}

export function invalidateSqliteTableSnapshotsOnRollback(db: Database.Database): void {
  dbRollbackEpochs.set(db, (dbRollbackEpochs.get(db) ?? 0) + 1)
  recordCorruptionSnapshots.delete(db)
  rollbackCacheClearers.forEach((clearer) => clearer(db))
}

onSyncDatabaseRollback(invalidateSqliteTableSnapshotsOnRollback)

export const sameSqliteDbSnapshotStamp = (
  a: SqliteDbSnapshotStamp,
  b: SqliteDbSnapshotStamp
): boolean =>
  a.tracked === b.tracked &&
  a.dataVersion === b.dataVersion &&
  a.rev === b.rev &&
  a.rollbackEpoch === b.rollbackEpoch

function readTrackedTableRev(db: Database.Database, group: SqliteTableRevGroup): number | null {
  try {
    const row = db.prepare('SELECT rev FROM temp._orca_table_revs WHERE tbl = ?').get(group)
    return row !== undefined ? Number(row.rev ?? 0) : null
  } catch {
    return null
  }
}

function installSqliteTableRevGroup(db: Database.Database, group: SqliteTableRevGroup): boolean {
  try {
    const triggers = SQLITE_REV_TABLES[group].flatMap((table) =>
      ['INSERT', 'UPDATE', 'DELETE'].map(
        (op) =>
          `CREATE TEMP TRIGGER IF NOT EXISTS _orca_rev_${table}_${op[0]} AFTER ${op} ON main.${table} BEGIN UPDATE _orca_table_revs SET rev = rev + 1 WHERE tbl = '${group}'; END`
      )
    )
    db.exec(
      `CREATE TEMP TABLE IF NOT EXISTS _orca_table_revs (tbl TEXT PRIMARY KEY, rev INTEGER NOT NULL);${triggers.join(';')};INSERT OR IGNORE INTO temp._orca_table_revs (tbl, rev) VALUES ('${group}', 0);`
    )
    return true
  } catch {
    return false
  }
}

export function readSqliteTableSnapshotStamp(
  db: Database.Database,
  group: SqliteTableRevGroup
): SqliteDbSnapshotStamp {
  const dataVersion = Number(db.prepare('PRAGMA data_version').get()?.data_version ?? 0)
  const rollbackEpoch = dbRollbackEpochs.get(db) ?? 0
  const rev =
    readTrackedTableRev(db, group) ??
    (installSqliteTableRevGroup(db, group) ? readTrackedTableRev(db, group) : null)
  return rev !== null
    ? { dataVersion, rev, tracked: true, rollbackEpoch }
    : {
        dataVersion,
        rev: Number(db.prepare('SELECT total_changes() AS tc').get()?.tc ?? 0),
        tracked: false,
        rollbackEpoch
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

export const hasExactAgentSessionStoreMetaKey = (db: Database.Database, key: string): boolean =>
  db.prepare(EXACT_META_SQL).get(key) !== undefined

export const hasMalformedAgentSessionStoreMetaKey = (db: Database.Database, key: string): boolean =>
  db.prepare(MALFORMED_META_SQL).get(key, Buffer.from(key, 'utf8')) !== undefined

export function readStrictBackgroundArrayKey(
  db: Database.Database,
  key: string
): { present: boolean; ids: string[]; unreadable: boolean } {
  const rows = db
    .prepare(
      `SELECT CAST(value AS BLOB) AS value_blob, CASE WHEN (${MALFORMED_BACKGROUND_META_SQL}) THEN 1 ELSE 0 END AS malformed
       FROM agent_session_store_meta WHERE key IN (?, ?)`
    )
    .all(key, Buffer.from(key, 'utf8'))
  if (rows.length === 0) {
    return { present: false, ids: [], unreadable: false }
  }
  const unreadable = { present: true, ids: [], unreadable: true }
  const raw =
    rows.length === 1 && Number(rows[0].malformed) !== 1
      ? decodeSqliteOperationKey(rows[0].value_blob)
      : null
  try {
    const parsed: unknown = raw !== null ? JSON.parse(raw) : null
    return Array.isArray(parsed) && parsed.every((id): id is string => isAgentSessionId(id))
      ? { present: true, ids: parsed, unreadable: false }
      : unreadable
  } catch {
    return unreadable
  }
}

export function readStrictAgentSessionBackgroundMeta(
  db: Database.Database
): StoredAgentSessionBackground & { hasUnreadableEntries: boolean } {
  const backfilled = hasExactAgentSessionStoreMetaKey(db, BACKGROUND_BACKFILLED_META)
  const primary = readStrictBackgroundArrayKey(db, BACKGROUND_SESSIONS_META)
  const overlay = readStrictBackgroundArrayKey(db, BACKGROUND_SESSIONS_OVERLAY_META)
  const ids = primary.unreadable
    ? overlay.unreadable
      ? []
      : overlay.ids
    : !overlay.unreadable && overlay.ids.length > 0
      ? [...new Set([...primary.ids, ...overlay.ids])]
      : primary.ids
  return { ids, backfilled, hasUnreadableEntries: primary.unreadable || overlay.unreadable }
}

/** Extracts all conservative `/clear` successor targets from a raw record row (including duplicate-key JSON). */
export function inspectConservativeRowClearSuccessors(
  db: Database.Database,
  row: SqliteRow
): { unparseable: boolean; successors: string[] } {
  const rawJson = decodeSqliteOperationKey(row.record_json)
  let parsed: unknown
  try {
    parsed = rawJson === null ? null : JSON.parse(rawJson)
  } catch {
    return { unparseable: true, successors: [] }
  }
  if (rawJson === null || typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { unparseable: true, successors: [] }
  }
  const successors = new Set<string>()
  const cmd = 'conversationCommand' in parsed ? parsed.conversationCommand : undefined
  if (
    typeof cmd === 'object' &&
    cmd !== null &&
    'command' in cmd &&
    cmd.command === 'clear' &&
    'phase' in cmd &&
    cmd.phase === 'committed' &&
    'replacementSessionId' in cmd &&
    typeof cmd.replacementSessionId === 'string' &&
    cmd.replacementSessionId.length > 0
  ) {
    successors.add(cmd.replacementSessionId)
  }
  if (Number(row.ambiguous) !== 1) {
    return { unparseable: false, successors: [...successors] }
  }
  if (rawJson.includes('\0')) {
    return { unparseable: true, successors: [...successors] }
  }
  try {
    const q = "SELECT value FROM json_tree(?) WHERE key = 'replacementSessionId' AND type = 'text'"
    for (const hit of db.prepare(q).all(rawJson)) {
      if (typeof hit.value === 'string' && hit.value.length > 0) {
        successors.add(hit.value)
      }
    }
    return { unparseable: false, successors: [...successors] }
  } catch {
    return { unparseable: true, successors: [...successors] }
  }
}

export type AgentSessionRecordCorruptionSnapshot = {
  stamp: SqliteDbSnapshotStamp
  hasUnparseableRecords: boolean
  hiddenClearSuccessors: Set<string>
  hasNonTextSessionIds: boolean
  hasInvalidRecordKeys: boolean
}

const recordCorruptionSnapshots = new WeakMap<Database, AgentSessionRecordCorruptionSnapshot>()

export const seedRecordCorruptionSnapshot = (
  db: Database.Database,
  snapshot: Omit<AgentSessionRecordCorruptionSnapshot, 'stamp'>
): AgentSessionRecordCorruptionSnapshot => {
  const fresh = {
    ...snapshot,
    stamp: readSqliteTableSnapshotStamp(db, 'records'),
    hiddenClearSuccessors: new Set(snapshot.hiddenClearSuccessors)
  }
  recordCorruptionSnapshots.set(db, fresh)
  return fresh
}

export function advanceCleanRecordSnapshotStamp(
  db: Database.Database,
  priorStamp: SqliteDbSnapshotStamp
): void {
  const cached = recordCorruptionSnapshots.get(db)
  if (!cached || !sameSqliteDbSnapshotStamp(cached.stamp, priorStamp)) {
    return
  }
  const next = readSqliteTableSnapshotStamp(db, 'records')
  if (
    next.dataVersion === cached.stamp.dataVersion &&
    next.tracked === cached.stamp.tracked &&
    next.rollbackEpoch === cached.stamp.rollbackEpoch
  ) {
    cached.stamp = next
  }
}

export function isRecordCorruptionSnapshotStale(
  db: Database.Database,
  cleanWriteBase = readSqliteTableSnapshotStamp(db, 'records')
): boolean {
  const cached = recordCorruptionSnapshots.get(db)
  return !cached || !sameSqliteDbSnapshotStamp(cached.stamp, cleanWriteBase)
}

export function getRecordCorruptionSnapshot(db: Database.Database) {
  const cached = recordCorruptionSnapshots.get(db)
  if (cached && !isRecordCorruptionSnapshotStale(db)) {
    return cached
  }
  let hasUnparseableRecords = false
  let hasNonTextSessionIds = false
  let hasInvalidRecordKeys = false
  const hiddenClearSuccessors = new Set<string>()
  const sql = `SELECT typeof(session_id) AS session_id_type, CAST(session_id AS BLOB) AS session_id_blob, CAST(record_json AS BLOB) AS record_json, CASE WHEN (${AMBIGUOUS_AGENT_SESSION_RECORD_SQL}) THEN 1 ELSE 0 END AS ambiguous FROM agent_session_records`
  for (const row of db.prepare(sql).all()) {
    hasNonTextSessionIds ||= row.session_id_type !== 'text'
    const key = decodeSqliteOperationKey(row.session_id_blob)
    hasUnparseableRecords ||= key === null
    hasInvalidRecordKeys ||= hasNonTextSessionIds || !key || key.includes('\0')
    const inspected = inspectConservativeRowClearSuccessors(db, row)
    hasUnparseableRecords ||= inspected.unparseable
    if (Number(row.ambiguous) === 1) {
      inspected.successors.forEach((successor) => hiddenClearSuccessors.add(successor))
    }
  }
  return seedRecordCorruptionSnapshot(db, {
    hasUnparseableRecords,
    hiddenClearSuccessors,
    hasNonTextSessionIds,
    hasInvalidRecordKeys
  })
}
