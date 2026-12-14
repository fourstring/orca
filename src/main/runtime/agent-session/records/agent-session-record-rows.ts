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
import { collectClearPredecessors } from './agent-session-record-lineage'
import type { AgentSessionStoreRowWrites } from '../../../native-chat/agent-session-journal/journal-writer-store-row-changes'
import { agentSessionRefusalError } from '../../../../shared/agent-session/failures/agent-session-wire-refusals'
import {
  isReadableAgentSessionStoreOperation,
  isReadableAgentSessionStoreRecord,
  isReadableAgentSessionStoreTab,
  isReadableRetiredAgentSessionClaimKey
} from './agent-session-store-row-rules'
import { agentSessionTabTableFromStored } from './agent-session-tab-table'
import {
  readAgentSessionBackgroundMeta,
  writeAgentSessionBackgroundMeta
} from './agent-session-background-meta'

/** Never-recorded differs from recorded-empty; legacy fallback cannot infer this from row count (#17439). */
export const AGENT_SESSION_TABS_RECORDED = 'session_tabs_recorded'

export function withoutRetiredLeaseLatches(lease: AgentSessionLease): AgentSessionLease {
  const current: AgentSessionLease & Record<string, unknown> = { ...lease }
  delete current.processlessAt
  delete current.settlementRetryRequired
  delete current.settlementRetryId
  delete current.journalCheckpoint
  return current
}

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export const AMBIGUOUS_AGENT_SESSION_RECORD_SQL = `typeof(session_id) != 'text' OR length(session_id) = 0 OR instr(CAST(session_id AS BLOB), X'00') > 0 OR typeof(record_json) != 'text' OR instr(CAST(record_json AS BLOB), X'00') > 0 OR NOT json_valid(record_json) OR json_type(record_json) != 'object' OR EXISTS (SELECT 1 FROM json_tree(record_json) WHERE typeof(key) = 'text' GROUP BY parent, key HAVING COUNT(*) > 1 OR MAX(instr(CAST(key AS BLOB), X'00')) > 0)`

export const AGENT_SESSION_RECORD_SELECT_COLUMNS = `CAST(session_id AS BLOB) AS session_id, record_json, CASE WHEN (${AMBIGUOUS_AGENT_SESSION_RECORD_SQL}) THEN 1 ELSE 0 END AS ambiguous`

/** Node's node:sqlite truncates TEXT at embedded NUL bytes; read CAST(... AS BLOB) as strict UTF-8 without stripping BOM. */
export function decodeSqliteOperationKey(value: unknown): string | null {
  if (!(value instanceof Uint8Array)) {
    return typeof value === 'string' ? value : null
  }
  try {
    return UTF8_DECODER.decode(value)
  } catch {
    return null
  }
}

export function loadSelectedAgentSessionRecordRow(
  state: AgentSessionStoreState,
  row: SqliteRow,
  unreconciled: boolean
): string | null {
  const id = decodeSqliteOperationKey(row.session_id)
  if (id === null) {
    return null
  }
  const amb = Number(row.ambiguous) === 1
  loadAgentSessionStoreRecordRow(
    state,
    id,
    amb ? null : text(row, 'record_json'),
    unreconciled,
    amb
  )
  return id
}

const text = (row: SqliteRow, column: string): string | null =>
  typeof row[column] === 'string' ? row[column] : null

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
  if (ambiguous) {
    state.records.delete(sessionId)
    state.unreadableRecords.set(sessionId, { reason: 'ambiguous_raw_record', raw: null })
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
  state.unreadableRecords.set(sessionId, {
    reason: unreadableRecordReason(value),
    raw: value,
    ...(conversation ? { conversation: Object.freeze(conversation) } : {})
  })
}

/** Observers read writer state; read-only or failed installations conservatively invalidate authority.
 * Unreadable operation/key/tab rows are skipped; unreadable records are set aside intact. */
export function loadAgentSessionStoreRows(
  db: Database.Database,
  unreconciled = false
): LoadedAgentSessionStoreState {
  const state: AgentSessionStoreState = {
    records: new Map(),
    operations: new Map(),
    retiredClaimKeys: [],
    unreadableRecords: new Map(),
    sessionTabs: null
  }
  // Read-only newer databases may lack tables; report no chats without creating them.
  const tableCheck = "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?"
  if (!db.prepare(tableCheck).get('agent_session_records')) {
    return { ...state, clearPredecessors: new Map() }
  }
  const clearPredecessors = collectClearPredecessors()
  const recordSql = `SELECT ${AGENT_SESSION_RECORD_SELECT_COLUMNS} FROM agent_session_records ORDER BY rowid`
  for (const row of db.prepare(recordSql).all()) {
    const sessionId = loadSelectedAgentSessionRecordRow(state, row, unreconciled)
    if (sessionId !== null) {
      clearPredecessors.add(state, sessionId)
    }
  }
  const opSql = `SELECT CASE WHEN typeof(operation_key) = 'text' THEN CAST(operation_key AS BLOB) ELSE NULL END AS operation_key,
    CASE WHEN typeof(row_json) = 'text' AND instr(CAST(row_json AS BLOB), X'00') = 0 THEN row_json ELSE NULL END AS row_json
    FROM agent_session_operations ORDER BY rowid`
  for (const row of db.prepare(opSql).all()) {
    const key = decodeSqliteOperationKey(row.operation_key)
    const parsed = parseJson(text(row, 'row_json'))
    if (key !== null && parsed.ok && isReadableAgentSessionStoreOperation(key, parsed.value)) {
      state.operations.set(key, parsed.value)
    }
  }
  const retiredSql =
    'SELECT key_id AS keyId, retired_at AS retiredAt FROM agent_session_retired_claim_keys ORDER BY rowid'
  for (const row of db.prepare(retiredSql).all()) {
    const entry = { keyId: row.keyId, retiredAt: Number(row.retiredAt) }
    if (isReadableRetiredAgentSessionClaimKey(entry)) {
      state.retiredClaimKeys.push(entry)
    }
  }
  state.sessionTabs = loadAgentSessionStoreTabs(db)
  return { ...state, clearPredecessors: clearPredecessors.finish() }
}

/** Installation invalidates prior authority without normalizing untouched saved records. A lease
 *  nothing can hold stays as saved: restart adjudication would free it unchanged, and every older
 *  build marks all leases itself when it opens. */
export function installAgentSessionStoreRows(db: Database.Database): LoadedAgentSessionStoreState {
  const state = loadAgentSessionStoreRows(db)
  const mark = db.prepare(`UPDATE agent_session_records
    SET record_json=json_set(record_json,'$.lease.unreconciled',json('true')) WHERE session_id=?`)
  for (const [id, record] of state.records) {
    if (!record.lease.unreconciled && agentSessionLeaseMayBeHeld(record.lease)) {
      mark.run(id)
      state.records.set(id, { ...record, lease: { ...record.lease, unreconciled: true } })
    }
  }
  return state
}

export function loadAgentSessionStoreTabs(
  db: Database.Database
): AgentSessionStoreState['sessionTabs'] {
  const recorded = db
    .prepare('SELECT 1 AS present FROM agent_session_store_meta WHERE key = ?')
    .get(AGENT_SESSION_TABS_RECORDED)
  const table = agentSessionTabTableFromStored([], readAgentSessionBackgroundMeta(db))
  const tabsSql =
    'SELECT tab_id AS tabId, session_id AS sessionId FROM agent_session_tabs ORDER BY position'
  for (const row of db.prepare(tabsSql).all()) {
    const entry = { tabId: row.tabId, sessionId: row.sessionId }
    if (
      isReadableAgentSessionStoreTab(entry) &&
      table.sessionIdFor(entry.tabId) === undefined &&
      table.tabIdFor(entry.sessionId) === undefined
    ) {
      table.show(entry.sessionId, entry.tabId)
    }
  }
  return recorded ? table : null
}

function writeTabIndex(
  db: Database.Database,
  index: NonNullable<AgentSessionStoreRowWrites['sessionTabs']>
): void {
  const saved = new Map<string, { sessionId: string; position: number }>()
  let tail = -1
  for (const row of db.prepare('SELECT tab_id,session_id,position FROM agent_session_tabs').all()) {
    const position = Number(row.position)
    saved.set(String(row.tab_id), { sessionId: String(row.session_id), position })
    tail = Math.max(tail, position)
  }
  const nextIds = new Set(index.tabs.map((tab) => tab.tabId))
  const deleteTab = db.prepare('DELETE FROM agent_session_tabs WHERE tab_id=?')
  for (const tabId of saved.keys()) {
    if (!nextIds.has(tabId)) {
      deleteTab.run(tabId)
    }
  }
  let previous = -1
  const upsert = db.prepare(`INSERT INTO agent_session_tabs (tab_id,session_id,position)
    VALUES (?,?,?) ON CONFLICT(tab_id) DO UPDATE
    SET session_id=excluded.session_id,position=excluded.position`)
  for (const { tabId, sessionId } of index.tabs) {
    const row = saved.get(tabId)
    if (row?.sessionId === sessionId && row.position > previous) {
      previous = row.position
    } else {
      previous = ++tail
      upsert.run(tabId, sessionId, previous)
    }
  }
  const metaSql = index.recorded
    ? 'INSERT OR REPLACE INTO agent_session_store_meta (key, value) VALUES (?, ?)'
    : 'DELETE FROM agent_session_store_meta WHERE key = ?'
  db.prepare(metaSql).run(
    ...(index.recorded ? [AGENT_SESSION_TABS_RECORDED, '1'] : [AGENT_SESSION_TABS_RECORDED])
  )
  writeAgentSessionBackgroundMeta(db, index)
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
  for (const [sessionId, json] of writes.records.upsert) {
    upsertRecord.run(sessionId, json)
  }
  const deleteRecord = db.prepare('DELETE FROM agent_session_records WHERE session_id = ?')
  for (const sessionId of writes.records.remove) {
    deleteRecord.run(sessionId)
  }
  const upsertOp = db.prepare(
    'INSERT INTO agent_session_operations (operation_key, row_json) VALUES (?, ?) ON CONFLICT(operation_key) DO UPDATE SET row_json = excluded.row_json'
  )
  for (const [key, json] of writes.operations.upsert) {
    upsertOp.run(key, json)
  }
  const deleteOp = db.prepare('DELETE FROM agent_session_operations WHERE operation_key = ?')
  for (const key of writes.operations.remove) {
    deleteOp.run(key)
  }
  if (writes.retiredClaimKeys) {
    db.prepare('DELETE FROM agent_session_retired_claim_keys').run()
    const insert = db.prepare(
      'INSERT INTO agent_session_retired_claim_keys (key_id, retired_at) VALUES (?, ?)'
    )
    for (const { keyId, retiredAt } of writes.retiredClaimKeys) {
      insert.run(keyId, retiredAt)
    }
  }
  if (writes.sessionTabs) {
    writeTabIndex(db, writes.sessionTabs)
  }
}
