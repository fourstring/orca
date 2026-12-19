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

export function hasBackgroundTable(db: Database): boolean {
  return (
    db
      .prepare(
        "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'agent_session_background'"
      )
      .get() !== undefined
  )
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
const backgroundTableRevInstalled = new WeakSet<Database>()
const rollbackCacheClearers = new Set<(db: Database) => void>()

export const registerSqliteRollbackCacheClearer = (clearer: (db: Database) => void): void => {
  rollbackCacheClearers.add(clearer)
}

export function invalidateSqliteTableSnapshotsOnRollback(db: Database): void {
  dbRollbackEpochs.set(db, (dbRollbackEpochs.get(db) ?? 0) + 1)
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

const revTriggersForTables = (tables: readonly string[], group: SqliteTableRevGroup): string[] =>
  tables.flatMap((table) =>
    ['INSERT', 'UPDATE', 'DELETE'].map(
      (op) =>
        `CREATE TEMP TRIGGER IF NOT EXISTS _orca_rev_${table}_${op[0]} AFTER ${op} ON main.${table} BEGIN UPDATE _orca_table_revs SET rev = rev + 1 WHERE tbl = '${group}'; END`
    )
  )

function installSqliteTableRevGroup(db: Database, group: SqliteTableRevGroup): boolean {
  try {
    const includeBg = group === 'tabs' && hasBackgroundTable(db)
    const tables = includeBg
      ? [...SQLITE_REV_TABLES.tabs, 'agent_session_background']
      : SQLITE_REV_TABLES[group]
    const triggers = revTriggersForTables(tables, group)
    db.exec(
      `CREATE TEMP TABLE IF NOT EXISTS _orca_table_revs (tbl TEXT PRIMARY KEY, rev INTEGER NOT NULL);${triggers.join(';')};INSERT OR IGNORE INTO temp._orca_table_revs (tbl, rev) VALUES ('${group}', 0);`
    )
    if (includeBg) {
      backgroundTableRevInstalled.add(db)
    }
    return true
  } catch {
    return false
  }
}

function ensureBackgroundTableRevTriggers(db: Database): void {
  if (backgroundTableRevInstalled.has(db) || !hasBackgroundTable(db)) {
    return
  }
  try {
    db.exec(`${revTriggersForTables(['agent_session_background'], 'tabs').join(';')};`)
    backgroundTableRevInstalled.add(db)
  } catch {
    // Read-only or unavailable temp triggers degrade to untracked stamps.
  }
}

export function readSqliteTableSnapshotStamp(
  db: Database,
  group: SqliteTableRevGroup
): SqliteDbSnapshotStamp {
  const dataVersion = Number(db.prepare('PRAGMA data_version').get()?.data_version ?? 0)
  const rollbackEpoch = dbRollbackEpochs.get(db) ?? 0
  let rev = readTrackedTableRev(db, group)
  if (rev !== null && group === 'tabs') {
    ensureBackgroundTableRevTriggers(db)
  } else if (rev === null && installSqliteTableRevGroup(db, group)) {
    rev = readTrackedTableRev(db, group)
  }
  return {
    dataVersion,
    rollbackEpoch,
    tracked: rev !== null,
    rev: rev ?? Number(db.prepare('SELECT total_changes() AS tc').get()?.tc ?? 0)
  }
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

registerSqliteRollbackCacheClearer((db) => {
  recordCorruptionSnapshots.delete(db)
  clearPublishedRecordReconciliation(db)
})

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
