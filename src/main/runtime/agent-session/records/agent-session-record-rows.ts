import { agentSessionConversationView } from '../../../../shared/agent-session/lifecycle/leases/agent-session-conversation-view'
import { agentSessionLeaseMayBeHeld } from '../../../../shared/agent-session/lifecycle/leases/agent-session-lease-adjudication'
// Load session/ledger rows once and persist only changed rows inside the journal transaction.
// Unreadable records remain present and immutable; every mutation of their ids is refused.

import {
  AGENT_SESSION_RECORD_SCHEMA_VERSION,
  isPersistedAgentSessionRecord,
  isPersistedAgentSessionObservationRecord,
  type AgentSessionLease
} from '../../../../shared/agent-session/lifecycle/agent-session-record'
import { decodePersistedAgentSessionRecord } from '../../../../shared/agent-session/lifecycle/records/agent-session-record-stored-form'
import type Database from '../../../sqlite/sync-database'
import type { SqliteRow } from '../../../sqlite/sqlite-statement'
import type {
  AgentSessionStoreState,
  LoadedAgentSessionStoreState
} from './agent-session-store-state'
import {
  advanceCleanRecordSnapshotStamp,
  classifyAgentSessionRecordKey,
  clearPublishedRecordReconciliation,
  collectRecordCorruption,
  consumeRecordInstallationRetryPending,
  currentRecordSnapshot,
  markPublishedRecordReconciliation,
  readSqliteTableSnapshotStamp,
  seedRecordCorruptionSnapshot
} from './agent-session-background-meta'
import {
  collectClearPredecessors,
  collectUnreadableLineage,
  markStoreStateUnparseableClearPredecessors
} from './agent-session-record-lineage'
import {
  advanceCleanOperationSnapshotStamp,
  loadAllOperationsForStoreLoad
} from '../../../native-chat/agent-session-journal/journal-writer-operation-expiry'
import type { AgentSessionStoreRowWrites } from '../../../native-chat/agent-session-journal/journal-writer-store-row-changes'
import { agentSessionRefusalError } from '../../../../shared/agent-session/failures/agent-session-wire-refusals'
import {
  AMBIGUOUS_AGENT_SESSION_OPERATION_JSON_SQL,
  AMBIGUOUS_AGENT_SESSION_RECORD_SQL,
  decodeSqliteOperationKey,
  markStoreStateSessionTabsUnreadable,
  setInvalidRecordKeysState
} from './agent-session-records-changed'
import {
  isReadableAgentSessionStoreRecord,
  isReadableRetiredAgentSessionClaimKey
} from './agent-session-store-row-rules'
import {
  AGENT_SESSION_TABS_RECORDED,
  advanceNonTabSnapshotTotalChanges,
  loadAgentSessionStoreTabs,
  loadAgentSessionStoreTabsWithStatus,
  writeAgentSessionStoreTabs
} from './agent-session-tab-index-holds'

export {
  AGENT_SESSION_TABS_RECORDED,
  AMBIGUOUS_AGENT_SESSION_OPERATION_JSON_SQL,
  AMBIGUOUS_AGENT_SESSION_RECORD_SQL,
  decodeSqliteOperationKey,
  loadAgentSessionStoreTabs
}

export function withoutRetiredLeaseLatches(lease: AgentSessionLease): AgentSessionLease {
  const current: AgentSessionLease & Record<string, unknown> = { ...lease }
  delete current.processlessAt
  delete current.settlementRetryRequired
  delete current.settlementRetryId
  delete current.journalCheckpoint
  return current
}

export const AGENT_SESSION_RECORD_SELECT_COLUMNS = `CAST(rowid AS TEXT) AS rowid, typeof(session_id) AS session_id_type, CAST(session_id AS BLOB) AS session_id, CAST(record_json AS BLOB) AS record_json, CASE WHEN (${AMBIGUOUS_AGENT_SESSION_RECORD_SQL}) THEN 1 ELSE 0 END AS ambiguous`

function unreadableSessionIdSentinel(row: SqliteRow): string {
  return row.session_id instanceof Uint8Array
    ? `\0invalid-utf8:${Buffer.from(row.session_id).toString('hex')}`
    : `\0invalid-row:${String(row.rowid ?? 'null')}`
}

export function loadSelectedAgentSessionRecordRow(
  state: AgentSessionStoreState,
  row: SqliteRow,
  unreconciled: boolean,
  id = decodeSqliteOperationKey(row.session_id)
): string {
  if (id === null) {
    const sentinel = unreadableSessionIdSentinel(row)
    state.records.delete(sentinel)
    state.unreadableRecords.set(sentinel, { reason: 'ambiguous_raw_record', raw: null })
    return sentinel
  }
  const json = Number(row.ambiguous) === 1 ? null : decodeSqliteOperationKey(row.record_json)
  loadAgentSessionStoreRecordRow(state, id, json, unreconciled, json === null)
  return id
}

function parseJson(json: string | null): { ok: true; value: unknown } | { ok: false } {
  try {
    return json === null ? { ok: false } : { ok: true, value: JSON.parse(json) }
  } catch {
    return { ok: false }
  }
}

function unreadableRecordReason(value: unknown): string {
  if (isPersistedAgentSessionRecord(value)) {
    return 'record_key_session_id_mismatch'
  }
  const schemaVersion =
    typeof value === 'object' && value !== null && 'schemaVersion' in value
      ? value.schemaVersion
      : undefined
  return schemaVersion === AGENT_SESSION_RECORD_SCHEMA_VERSION
    ? 'current_shape_invalid'
    : 'unsupported_schema'
}

export function loadAgentSessionStoreRecordRow(
  state: AgentSessionStoreState,
  sessionId: string,
  json: string | null,
  unreconciled: boolean,
  ambiguous = false
): void {
  if (ambiguous || state.unreadableRecords.has(sessionId)) {
    state.records.delete(sessionId)
    if (ambiguous) {
      state.unreadableRecords.set(sessionId, { reason: 'ambiguous_raw_record', raw: null })
    }
    return
  }
  const parsed = parseJson(json)
  const value = parsed.ok ? parsed.value : json
  if (parsed.ok && isReadableAgentSessionStoreRecord(sessionId, value)) {
    const { record } = decodePersistedAgentSessionRecord(value)
    const lease = withoutRetiredLeaseLatches(record.lease)
    // The same leases installation marks, so a retried installation agrees with this view.
    state.records.set(sessionId, {
      ...record,
      lease:
        unreconciled && agentSessionLeaseMayBeHeld(lease) ? { ...lease, unreconciled: true } : lease
    })
    return
  }
  const decoded =
    isPersistedAgentSessionObservationRecord(value) && value.sessionId === sessionId
      ? decodePersistedAgentSessionRecord(structuredClone(value)).record
      : undefined
  const conversation = decoded
    ? agentSessionConversationView({
        ...decoded,
        lease: { ...decoded.lease, unreconciled: true }
      })
    : undefined
  state.records.delete(sessionId)
  state.unreadableRecords.set(sessionId, {
    reason: unreadableRecordReason(value),
    raw: value,
    ...(conversation ? { conversation: Object.freeze(conversation) } : {})
  })
}

const emptyStore = (): AgentSessionStoreState => ({
  records: new Map(),
  operations: new Map(),
  retiredClaimKeys: [],
  unreadableRecords: new Map(),
  sessionTabs: null
})

function scanRecordRows(
  db: Database,
  state: AgentSessionStoreState,
  unreconciled: boolean,
  clearPredecessors?: ReturnType<typeof collectClearPredecessors>
) {
  const collectLineage = collectUnreadableLineage()
  const { metadata, inspect } = collectRecordCorruption(db)
  const recordSql = `SELECT ${AGENT_SESSION_RECORD_SELECT_COLUMNS} FROM agent_session_records ORDER BY rowid`
  for (const row of db.prepare(recordSql).all()) {
    const key = classifyAgentSessionRecordKey(row.session_id_type, row.session_id)
    const sessionId = loadSelectedAgentSessionRecordRow(state, row, unreconciled, key.decoded)
    clearPredecessors?.add(state, sessionId)
    const inspected = inspect(row, key)
    collectLineage(state, sessionId, inspected)
    inspected.successors.forEach((successor) => clearPredecessors?.addEdge(sessionId, successor))
  }
  markStoreStateUnparseableClearPredecessors(state)
  setInvalidRecordKeysState(state, metadata.hasInvalidRecordKeys)
  return seedRecordCorruptionSnapshot(db, {
    ...metadata,
    decodedRecords: clearPredecessors ? new Map(state.records) : state.records,
    decodedUnreadable: state.unreadableRecords
  })
}

export const refreshRecordCorruptionSnapshot = (db: Database) =>
  scanRecordRows(db, emptyStore(), false)

export function ensureDecodedRecordCorruptionSnapshot(db: Database) {
  const cached = currentRecordSnapshot(db)
  const { decodedRecords, decodedUnreadable } = cached ?? {}
  return cached && decodedRecords && decodedUnreadable
    ? { ...cached, decodedRecords, decodedUnreadable }
    : refreshRecordCorruptionSnapshot(db)
}

/** Observers read writer state; read-only or failed installations conservatively invalidate authority.
 * Unreadable operation/key/tab rows are skipped; unreadable records are set aside intact. */
export function loadAgentSessionStoreRows(
  db: Database,
  unreconciled = false
): LoadedAgentSessionStoreState {
  const state = emptyStore()
  // Read-only newer databases may lack tables; report no chats without creating them.
  const tableCheck = "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?"
  if (!db.prepare(tableCheck).get('agent_session_records')) {
    return { ...state, clearPredecessors: new Map() }
  }
  const clearPredecessors = collectClearPredecessors()
  scanRecordRows(db, state, unreconciled, clearPredecessors)
  loadAllOperationsForStoreLoad(db, state.operations)
  const retiredSql =
    'SELECT key_id AS keyId, retired_at AS retiredAt FROM agent_session_retired_claim_keys ORDER BY rowid'
  for (const row of db.prepare(retiredSql).all()) {
    const entry = { keyId: row.keyId, retiredAt: Number(row.retiredAt) }
    if (isReadableRetiredAgentSessionClaimKey(entry)) {
      state.retiredClaimKeys.push(entry)
    }
  }
  const { sessionTabs, hasUnreadableEntries, protectedTabIds, protectedSessionIds } =
    loadAgentSessionStoreTabsWithStatus(db)
  state.sessionTabs = sessionTabs
  if (hasUnreadableEntries || protectedTabIds.size || protectedSessionIds.size) {
    markStoreStateSessionTabsUnreadable(state, protectedTabIds, protectedSessionIds)
  }
  return {
    ...state,
    clearPredecessors: clearPredecessors.finish(),
    localFolderWorkspaceIds: clearPredecessors.localFolderWorkspaceIds
  }
}

/** Installation invalidates prior authority without normalizing untouched saved records. A lease
 *  nothing can hold stays as saved: restart adjudication would free it unchanged, and every older
 *  build marks all leases itself when it opens. */
export function installAgentSessionStoreRows(db: Database.Database): LoadedAgentSessionStoreState {
  const state = loadAgentSessionStoreRows(db)
  const priorStamp = readSqliteTableSnapshotStamp(db, 'records')
  let updated = false
  const mark = db.prepare(`UPDATE agent_session_records
    SET record_json=json_set(record_json,'$.lease.unreconciled',json('true')) WHERE session_id=?`)
  for (const [id, record] of state.records) {
    if (!record.lease.unreconciled && agentSessionLeaseMayBeHeld(record.lease)) {
      mark.run(id)
      updated = true
      state.records.set(id, { ...record, lease: { ...record.lease, unreconciled: true } })
    }
  }
  if (updated) {
    const cached = advanceCleanRecordSnapshotStamp(db, priorStamp)
    if (cached) {
      cached.decodedRecords = new Map(state.records)
    }
    if (!priorStamp.tracked) {
      advanceNonTabSnapshotTotalChanges(db, priorStamp)
      advanceCleanOperationSnapshotStamp(db, priorStamp)
    }
  }
  if (consumeRecordInstallationRetryPending(db)) {
    clearPublishedRecordReconciliation(db)
  } else {
    markPublishedRecordReconciliation(db, state.records, state.unreadableRecords.keys())
  }
  return state
}

// TEMPORARY: ledger co-write preserves cross-family identity until every mutation uses receipts.
export function insertAgentSessionOperationRowsIfAbsent(
  db: Database.Database,
  rows: AgentSessionStoreRowWrites['operations']['upsert']
): void {
  const sql =
    'INSERT INTO agent_session_operations (operation_key, row_json) VALUES (?, ?) ON CONFLICT(operation_key) DO NOTHING'
  const insert = db.prepare(sql)
  for (const [key, json] of rows) {
    if (insert.run(key, json).changes === 0) {
      throw agentSessionRefusalError('agent_session_operation_unknown', {
        reason: 'outcomeUnknown'
      })
    }
  }
}

/** Exactly the rows a transaction changed. The caller holds the journal transaction. */
export function writeAgentSessionStoreRows(
  db: Database.Database,
  writes: AgentSessionStoreRowWrites
): void {
  const upsertRecord = db.prepare(
    'INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET record_json = excluded.record_json'
  )
  writes.records.upsert.forEach(([sessionId, json]) => upsertRecord.run(sessionId, json))
  const deleteRecord = db.prepare('DELETE FROM agent_session_records WHERE session_id = ?')
  writes.records.remove.forEach((sessionId) => deleteRecord.run(sessionId))
  const upsertOp = db.prepare(
    'INSERT INTO agent_session_operations (operation_key, row_json) VALUES (?, ?) ON CONFLICT(operation_key) DO UPDATE SET row_json = excluded.row_json'
  )
  writes.operations.upsert.forEach(([key, json]) => upsertOp.run(key, json))
  const deleteOp = db.prepare('DELETE FROM agent_session_operations WHERE operation_key = ?')
  writes.operations.remove.forEach((key) => deleteOp.run(key))
  if (writes.retiredClaimKeys) {
    db.prepare('DELETE FROM agent_session_retired_claim_keys').run()
    const insert = db.prepare(
      'INSERT INTO agent_session_retired_claim_keys (key_id, retired_at) VALUES (?, ?)'
    )
    writes.retiredClaimKeys.forEach(({ keyId, retiredAt }) => insert.run(keyId, retiredAt))
  }
  if (writes.sessionTabs) {
    writeAgentSessionStoreTabs(db, writes.sessionTabs)
  }
}
