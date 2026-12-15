import { isAgentSessionId } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import type { AgentSessionRecord } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import { onSyncDatabaseRollback, type default as Database } from '../../../sqlite/sync-database'
import type { AgentSessionStoreState } from './agent-session-store-state'
import type { AgentSessionStoreRowWrites } from '../../../native-chat/agent-session-journal/journal-writer-store-row-changes'
import type { SqliteRow } from '../../../sqlite/sqlite-statement'
import { inspectRawClearSuccessors } from './agent-session-record-lineage'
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

function readBackgroundSessionIds(db: Database): string[] {
  const value = readMeta(db, BACKGROUND_SESSIONS_META)
  try {
    const ids: unknown = typeof value === 'string' ? JSON.parse(value) : []
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

export const readAgentSessionBackgroundMeta = (db: Database): StoredAgentSessionBackground => ({
  ids: readBackgroundSessionIds(db),
  backfilled: readMeta(db, BACKGROUND_BACKFILLED_META) !== undefined
})

/** Most tab writes keep the background list (`background: null`); those writes skip it. */
export function writeAgentSessionBackgroundMeta(
  db: Database,
  write: { background: string[] | null; backgroundBackfilled: boolean }
): void {
  if (write.background) {
    const ids = write.background
    writeMeta(db, BACKGROUND_SESSIONS_META, ids.length ? JSON.stringify(ids) : null)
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
const dbRollbackEpochs = new WeakMap<Database, number>()
const rollbackCacheClearers = new Set<(db: Database) => void>()

export const registerSqliteRollbackCacheClearer = (clearer: (db: Database) => void): void => {
  rollbackCacheClearers.add(clearer)
}

export function invalidateSqliteTableSnapshotsOnRollback(db: Database): void {
  dbRollbackEpochs.set(db, (dbRollbackEpochs.get(db) ?? 0) + 1)
  recordCorruptionSnapshots.delete(db)
  clearPublishedRecordReconciliation(db)
  rollbackCacheClearers.forEach((clearer) => clearer(db))
}

onSyncDatabaseRollback(invalidateSqliteTableSnapshotsOnRollback)

export const sameSqliteDbSnapshotStamp = (a: SqliteDbSnapshotStamp, b: SqliteDbSnapshotStamp) =>
  a.tracked === b.tracked &&
  a.dataVersion === b.dataVersion &&
  a.rev === b.rev &&
  a.rollbackEpoch === b.rollbackEpoch

function readTrackedTableRev(db: Database, group: SqliteTableRevGroup): number | null {
  try {
    const row = db.prepare('SELECT rev FROM temp._orca_table_revs WHERE tbl = ?').get(group)
    return row !== undefined ? Number(row.rev ?? 0) : null
  } catch {
    return null
  }
}

function installSqliteTableRevGroup(db: Database, group: SqliteTableRevGroup): boolean {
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
  db: Database,
  group: SqliteTableRevGroup
): SqliteDbSnapshotStamp {
  const dataVersion = Number(db.prepare('PRAGMA data_version').get()?.data_version ?? 0)
  const rollbackEpoch = dbRollbackEpochs.get(db) ?? 0
  const rev =
    readTrackedTableRev(db, group) ??
    (installSqliteTableRevGroup(db, group) ? readTrackedTableRev(db, group) : null)
  return {
    dataVersion,
    rollbackEpoch,
    tracked: rev !== null,
    rev: rev ?? Number(db.prepare('SELECT total_changes() AS tc').get()?.tc ?? 0)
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
    return { present: false, ids: [], unreadable: false }
  }
  const unreadable = { present: true, ids: [], unreadable: true }
  const raw =
    rows.length === 1 && Number(rows[0].malformed) !== 1
      ? decodeSqliteOperationKey(rows[0].value_blob)
      : null
  try {
    const parsed: unknown = raw !== null ? JSON.parse(raw) : null
    return Array.isArray(parsed) && parsed.every(isAgentSessionId)
      ? { present: true, ids: parsed, unreadable: false }
      : unreadable
  } catch {
    return unreadable
  }
}

export function readStrictAgentSessionBackgroundMeta(
  db: Database
): StoredAgentSessionBackground & { hasUnreadableEntries: boolean } {
  const backfilled = hasExactAgentSessionStoreMetaKey(db, BACKGROUND_BACKFILLED_META)
  const primary = readStrictBackgroundArrayKey(db, BACKGROUND_SESSIONS_META)
  const overlay = readStrictBackgroundArrayKey(db, BACKGROUND_SESSIONS_OVERLAY_META)
  const ids = primary.unreadable
    ? overlay.ids
    : overlay.ids.length
      ? [...new Set([...primary.ids, ...overlay.ids])]
      : primary.ids
  return { ids, backfilled, hasUnreadableEntries: primary.unreadable || overlay.unreadable }
}

export function inspectConservativeRowClearSuccessors(db: Database, row: SqliteRow) {
  const raw = decodeSqliteOperationKey(row.record_json)
  return inspectRawClearSuccessors(raw, Number(row.ambiguous) === 1, (json) => {
    const sql =
      "SELECT value FROM json_tree(?) WHERE key = 'replacementSessionId' AND type = 'text'"
    return db.prepare(sql).all(json)
  })
}

export function classifyAgentSessionRecordKey(sessionIdType: unknown, sessionIdBlob: unknown) {
  const nonText = sessionIdType !== 'text'
  const decoded = decodeSqliteOperationKey(sessionIdBlob)
  const invalidKey = nonText || !decoded || decoded.includes('\0')
  return { decoded, nonText, unparseable: decoded === null, invalidKey }
}

const recordInstallationRetryPending = new WeakSet<Database>()
export function markRecordInstallationRetryPending(db: Database): void {
  recordInstallationRetryPending.add(db)
}
export const consumeRecordInstallationRetryPending = (db: Database): boolean =>
  recordInstallationRetryPending.delete(db)

type Records = AgentSessionStoreState['records']
type RecordChanges = { draft: AgentSessionStoreState; writes: AgentSessionStoreRowWrites }
type Publication = { stamp: SqliteDbSnapshotStamp; records: Records; unreadableIds: Set<string> }
const publications = new WeakMap<Database, Publication>()
const recordStamp = (db: Database) => readSqliteTableSnapshotStamp(db, 'records')

export function needsPublishedRecordReconciliation(db: Database, stamp: SqliteDbSnapshotStamp) {
  const entry = publications.get(db)
  return !entry || !sameSqliteDbSnapshotStamp(entry.stamp, stamp)
}

type PublishedRecords = {
  readonly records: ReadonlyMap<string, AgentSessionRecord>
  readonly unreadableIds: ReadonlySet<string>
}
export const readPublishedRecordReconciliation = (db: Database): PublishedRecords | undefined =>
  publications.get(db)

export function clearPublishedRecordReconciliation(db: Database): void {
  publications.delete(db)
}

export function markPublishedRecordReconciliation(
  db: Database,
  records: Records,
  ids: Iterable<string>
): void {
  const stamp = recordStamp(db)
  publications.set(db, { stamp, records: new Map(records), unreadableIds: new Set(ids) })
}

function applyRecordChanges(records: Records, { draft, writes }: RecordChanges) {
  for (const [id] of writes.records.upsert) {
    records.set(id, draft.records.get(id)!)
  }
  writes.records.remove.forEach((id) => records.delete(id))
}

export function advancePublishedRecordReconciliation(
  db: Database,
  prior: SqliteDbSnapshotStamp,
  changes: RecordChanges
) {
  const entry = publications.get(db)
  if (entry && sameSqliteDbSnapshotStamp(entry.stamp, prior)) {
    entry.stamp = recordStamp(db)
    applyRecordChanges(entry.records, changes)
  }
}

export type AgentSessionRecordCorruptionSnapshot = {
  stamp: SqliteDbSnapshotStamp
  hasUnparseableRecords: boolean
  hiddenClearSuccessors: Set<string>
  hasNonTextSessionIds: boolean
  hasInvalidRecordKeys: boolean
  decodedRecords?: AgentSessionStoreState['records']
  decodedUnreadable?: AgentSessionStoreState['unreadableRecords']
}

const recordCorruptionSnapshots = new WeakMap<Database, AgentSessionRecordCorruptionSnapshot>()

export function seedRecordCorruptionSnapshot<
  Snapshot extends Omit<AgentSessionRecordCorruptionSnapshot, 'stamp'>
>(db: Database, snapshot: Snapshot) {
  const fresh = { ...snapshot, stamp: recordStamp(db) }
  recordCorruptionSnapshots.set(db, fresh)
  return fresh
}

export function currentRecordSnapshot(db: Database, stamp = recordStamp(db)) {
  const cached = recordCorruptionSnapshots.get(db)
  return cached && sameSqliteDbSnapshotStamp(cached.stamp, stamp) ? cached : undefined
}

export function advanceCleanRecordSnapshotStamp(
  db: Database,
  prior: SqliteDbSnapshotStamp,
  changes?: RecordChanges
) {
  const cached = currentRecordSnapshot(db, prior)
  if (!cached) {
    return undefined
  }
  const next = recordStamp(db)
  if (!sameSqliteDbSnapshotStamp({ ...next, rev: prior.rev }, prior)) {
    return undefined
  }
  if (changes && cached.decodedRecords) {
    applyRecordChanges(cached.decodedRecords, changes)
  }
  cached.stamp = next
  return cached
}

export function collectRecordCorruption(db: Database) {
  const metadata = {
    hasUnparseableRecords: false,
    hasNonTextSessionIds: false,
    hasInvalidRecordKeys: false,
    hiddenClearSuccessors: new Set<string>()
  }
  function inspect(row: SqliteRow, key: ReturnType<typeof classifyAgentSessionRecordKey>) {
    const inspected = inspectConservativeRowClearSuccessors(db, row)
    metadata.hasUnparseableRecords ||= key.unparseable || inspected.unparseable
    metadata.hasNonTextSessionIds ||= key.nonText
    metadata.hasInvalidRecordKeys ||= key.invalidKey
    if (Number(row.ambiguous) === 1) {
      inspected.successors.forEach((id) => metadata.hiddenClearSuccessors.add(id))
    }
    return inspected
  }
  return { metadata, inspect }
}

export function getRecordCorruptionSnapshot(db: Database) {
  const cached = currentRecordSnapshot(db)
  if (cached) {
    return cached
  }
  const { metadata, inspect } = collectRecordCorruption(db)
  const sql = `SELECT typeof(session_id) AS session_id_type, CAST(session_id AS BLOB) AS session_id_blob, CAST(record_json AS BLOB) AS record_json, CASE WHEN (${AMBIGUOUS_AGENT_SESSION_RECORD_SQL}) THEN 1 ELSE 0 END AS ambiguous FROM agent_session_records`
  for (const row of db.prepare(sql).all()) {
    inspect(row, classifyAgentSessionRecordKey(row.session_id_type, row.session_id_blob))
  }
  return seedRecordCorruptionSnapshot(db, metadata)
}
