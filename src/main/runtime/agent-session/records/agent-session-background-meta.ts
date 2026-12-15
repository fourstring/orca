import { isAgentSessionId } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import type Database from '../../../sqlite/sync-database'
import type { SqliteRow } from '../../../sqlite/sqlite-statement'
import {
  AMBIGUOUS_AGENT_SESSION_RECORD_SQL,
  decodeSqliteOperationKey
} from './agent-session-records-changed'
import { clearSuccessor } from './agent-session-sender-identity-revision'
import type { AgentSessionStoreState } from './agent-session-store-state'
import type { StoredAgentSessionBackground } from './agent-session-tab-table'

/** A JSON list of open chats with no tab; older builds ignore it. */
export const BACKGROUND_SESSIONS_META = 'background_sessions'
export const BACKGROUND_SESSIONS_OVERLAY_META = 'background_sessions_overlay'
/** TEMPORARY: marks the one-time background backfill done; delete with it after the next release. */
export const BACKGROUND_BACKFILLED_META = 'background_sessions_backfilled'

function readMeta(db: Database.Database, key: string): unknown {
  return db.prepare('SELECT value FROM agent_session_store_meta WHERE key = ?').get(key)?.value
}

/** Sets or, with null, removes one store meta key. */
function writeMeta(db: Database.Database, key: string, value: string | null): void {
  db.prepare(
    value === null
      ? 'DELETE FROM agent_session_store_meta WHERE key = ?1'
      : 'INSERT OR REPLACE INTO agent_session_store_meta (key, value) VALUES (?1, ?2)'
  ).run(...(value === null ? [key] : [key, value]))
}

function readBackgroundSessionIds(db: Database.Database): string[] {
  const value = readMeta(db, BACKGROUND_SESSIONS_META)
  try {
    const ids: unknown = typeof value === 'string' ? JSON.parse(value) : []
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []
  } catch {
    // An unreadable list only costs those chats their open state: their mail waits.
    return []
  }
}

export function readAgentSessionBackgroundMeta(
  db: Database.Database
): StoredAgentSessionBackground {
  return {
    ids: readBackgroundSessionIds(db),
    backfilled: readMeta(db, BACKGROUND_BACKFILLED_META) !== undefined
  }
}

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

export type SqliteDbSnapshotStamp = { dataVersion: number; totalChanges: number }

export function readSqliteDbSnapshotStamp(db: Database.Database): SqliteDbSnapshotStamp {
  const dv = db.prepare('PRAGMA data_version').get()
  const tc = db.prepare('SELECT total_changes() AS tc').get()
  return { dataVersion: Number(dv?.data_version ?? 0), totalChanges: Number(tc?.tc ?? 0) }
}

const MALFORMED_BACKGROUND_META_SQL = `typeof(key) != 'text' OR typeof(value) != 'text'
  OR instr(CAST(value AS BLOB), X'00') > 0 OR NOT json_valid(value) OR json_type(value) != 'array'
  OR EXISTS (SELECT 1 FROM json_tree(value) WHERE typeof(key) = 'text' GROUP BY parent, key HAVING COUNT(*) > 1 OR MAX(instr(CAST(key AS BLOB), X'00')) > 0)
  OR EXISTS (SELECT 1 FROM json_each(value) WHERE type != 'text' OR instr(CAST(value AS BLOB), X'00') > 0)`

export function hasExactAgentSessionStoreMetaKey(db: Database.Database, key: string): boolean {
  return (
    db
      .prepare(
        "SELECT 1 AS present FROM agent_session_store_meta WHERE key = ?1 AND typeof(key) = 'text' AND CAST(key AS BLOB) = CAST(?1 AS BLOB) AND typeof(value) = 'text' AND CAST(value AS BLOB) = CAST('1' AS BLOB)"
      )
      .get(key) !== undefined
  )
}

export function hasMalformedAgentSessionStoreMetaKey(db: Database.Database, key: string): boolean {
  return (
    db
      .prepare(
        "SELECT 1 AS present FROM agent_session_store_meta WHERE key IN (?1, ?2) AND NOT (typeof(key) = 'text' AND CAST(key AS BLOB) = CAST(?1 AS BLOB) AND typeof(value) = 'text' AND CAST(value AS BLOB) = CAST('1' AS BLOB)) LIMIT 1"
      )
      .get(key, Buffer.from(key, 'utf8')) !== undefined
  )
}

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
  if (rows.length > 1 || Number(rows[0].malformed) === 1) {
    return { present: true, ids: [], unreadable: true }
  }
  const raw = decodeSqliteOperationKey(rows[0].value_blob)
  if (raw === null) {
    return { present: true, ids: [], unreadable: true }
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed) || !parsed.every((id): id is string => isAgentSessionId(id))) {
      return { present: true, ids: [], unreadable: true }
    }
    return { present: true, ids: parsed, unreadable: false }
  } catch {
    return { present: true, ids: [], unreadable: true }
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
  if (rawJson === null) {
    return { unparseable: true, successors: [] }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    return { unparseable: true, successors: [] }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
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
  if (Number(row.ambiguous) === 1) {
    if (rawJson.includes('\0')) {
      return { unparseable: true, successors: [...successors] }
    }
    try {
      const q =
        "SELECT value FROM json_tree(?) WHERE key = 'replacementSessionId' AND type = 'text'"
      for (const hit of db.prepare(q).all(rawJson)) {
        if (typeof hit.value === 'string' && hit.value.length > 0) {
          successors.add(hit.value)
        }
      }
    } catch {
      return { unparseable: true, successors: [...successors] }
    }
  }
  return { unparseable: false, successors: [...successors] }
}

export type AgentSessionRecordCorruptionSnapshot = {
  stamp: SqliteDbSnapshotStamp
  hasUnparseableRecords: boolean
  hiddenClearSuccessors: Set<string>
  hasNonTextSessionIds: boolean
}

const recordCorruptionSnapshots = new WeakMap<
  Database.Database,
  AgentSessionRecordCorruptionSnapshot
>()

export function seedRecordCorruptionSnapshot(
  db: Database.Database,
  snapshot: Omit<AgentSessionRecordCorruptionSnapshot, 'stamp'>
): void {
  recordCorruptionSnapshots.set(db, {
    stamp: readSqliteDbSnapshotStamp(db),
    hasUnparseableRecords: snapshot.hasUnparseableRecords,
    hiddenClearSuccessors: new Set(snapshot.hiddenClearSuccessors),
    hasNonTextSessionIds: snapshot.hasNonTextSessionIds
  })
}

export function advanceCleanRecordSnapshotStamp(
  db: Database.Database,
  priorStamp: SqliteDbSnapshotStamp
): void {
  const cached = recordCorruptionSnapshots.get(db)
  if (
    !cached ||
    cached.stamp.dataVersion !== priorStamp.dataVersion ||
    cached.stamp.totalChanges !== priorStamp.totalChanges
  ) {
    return
  }
  const next = readSqliteDbSnapshotStamp(db)
  if (next.dataVersion === cached.stamp.dataVersion) {
    cached.stamp = next
  }
}

export function getRecordCorruptionSnapshot(
  db: Database.Database
): AgentSessionRecordCorruptionSnapshot {
  const stamp = readSqliteDbSnapshotStamp(db)
  const cached = recordCorruptionSnapshots.get(db)
  if (
    cached &&
    cached.stamp.dataVersion === stamp.dataVersion &&
    cached.stamp.totalChanges === stamp.totalChanges
  ) {
    return cached
  }
  let hasUnparseableRecords = false
  let hasNonTextSessionIds = false
  const hiddenClearSuccessors = new Set<string>()
  const sql = `SELECT typeof(session_id) AS session_id_type, CAST(record_json AS BLOB) AS record_json, 1 AS ambiguous
    FROM agent_session_records WHERE (${AMBIGUOUS_AGENT_SESSION_RECORD_SQL})`
  for (const row of db.prepare(sql).all()) {
    if (row.session_id_type !== 'text') {
      hasNonTextSessionIds = true
    }
    const inspected = inspectConservativeRowClearSuccessors(db, row)
    if (inspected.unparseable) {
      hasUnparseableRecords = true
    }
    for (const successor of inspected.successors) {
      hiddenClearSuccessors.add(successor)
    }
  }
  const fresh = { stamp, hasUnparseableRecords, hiddenClearSuccessors, hasNonTextSessionIds }
  recordCorruptionSnapshots.set(db, fresh)
  return fresh
}

const SINGLE_SESSION_CLEAR_PREDECESSOR_SQL = `SELECT 1 FROM agent_session_records
  WHERE CASE WHEN json_valid(record_json) THEN json_extract(record_json, '$.conversationCommand.replacementSessionId') END = ?1
  AND NOT (session_id = ?1 AND typeof(session_id) = 'text' AND CAST(session_id AS BLOB) = CAST(?1 AS BLOB)) LIMIT 1`

/** Authoritative writer-side negative check: refuses single-session delete if any predecessor or unparseable row exists. */
export function hasSingleSessionClearConflict(
  db: Database.Database,
  state: AgentSessionStoreState,
  sessionIds: readonly string[]
): boolean {
  if (sessionIds.length !== 1) {
    return true
  }
  const targetId = sessionIds[0]!
  if (
    clearSuccessor(state.records.get(targetId)) !== null ||
    db.prepare(SINGLE_SESSION_CLEAR_PREDECESSOR_SQL).get(targetId) !== undefined
  ) {
    return true
  }
  const snapshot = getRecordCorruptionSnapshot(db)
  return snapshot.hasUnparseableRecords || snapshot.hiddenClearSuccessors.has(targetId)
}
