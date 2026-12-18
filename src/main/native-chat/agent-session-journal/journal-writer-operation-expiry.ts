import type { AgentSessionOperationRow } from '../../../shared/agent-session/lifecycle/operations/agent-session-operation-ledger'
import type Database from '../../sqlite/sync-database'
import {
  advanceCleanRecordSnapshotStamp,
  readSqliteTableSnapshotStamp,
  registerSqliteRollbackCacheClearer,
  sameSqliteDbSnapshotStamp,
  type SqliteDbSnapshotStamp
} from '../../runtime/agent-session/records/agent-session-background-meta'
import {
  AMBIGUOUS_AGENT_SESSION_OPERATION_JSON_SQL,
  decodeSqliteOperationKey
} from '../../runtime/agent-session/records/agent-session-records-changed'
import { isReadableAgentSessionStoreOperation } from '../../runtime/agent-session/records/agent-session-store-row-rules'
import { advanceNonTabSnapshotTotalChanges } from '../../runtime/agent-session/records/agent-session-tab-index-holds'

const PRUNE_BATCH_SIZE = 128

type PruneCursor = { expiresAt: number; keyBytes: Uint8Array; rowidText: string }
type MatchedOperation = { rowidText: string; keyBytes: Uint8Array; key: string }

export type NonCanonicalOperationEntry = {
  keyType: unknown
  keyBytes: Uint8Array | null
  shadowedOperationIds?: Set<string>
}

const operationCorruptionSnapshots = new WeakMap<
  Database.Database,
  { stamp: SqliteDbSnapshotStamp; nonCanonical: NonCanonicalOperationEntry[] }
>()
registerSqliteRollbackCacheClearer((db) => operationCorruptionSnapshots.delete(db))

function parseOperationRowJson(value: unknown): unknown {
  if (typeof value !== 'string') {
    return null
  }
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

export function extractShadowedOperationIds(
  db: Database.Database,
  rawJson: string | null
): Set<string> | undefined {
  if (rawJson === null || rawJson.includes('\0')) {
    return undefined
  }
  const ids = new Set<string>()
  try {
    for (const hit of db
      .prepare("SELECT value FROM json_tree(?) WHERE key = 'operationId' AND type = 'text'")
      .all(rawJson)) {
      if (typeof hit.value === 'string' && hit.value.length > 0) {
        ids.add(hit.value)
      }
    }
  } catch {
    return undefined
  }
  return ids.size > 0 ? ids : undefined
}

export function seedOperationCorruptionSnapshot(
  db: Database.Database,
  nonCanonical: readonly NonCanonicalOperationEntry[]
): void {
  operationCorruptionSnapshots.set(db, {
    stamp: readSqliteTableSnapshotStamp(db, 'operations'),
    nonCanonical: [...nonCanonical]
  })
}

export function advanceCleanOperationSnapshotStamp(
  db: Database.Database,
  priorStamp: SqliteDbSnapshotStamp
): void {
  const cached = operationCorruptionSnapshots.get(db)
  if (!cached || !sameSqliteDbSnapshotStamp(cached.stamp, priorStamp)) {
    return
  }
  const next = readSqliteTableSnapshotStamp(db, 'operations')
  if (
    next.dataVersion === cached.stamp.dataVersion &&
    next.tracked === cached.stamp.tracked &&
    next.rollbackEpoch === cached.stamp.rollbackEpoch
  ) {
    cached.stamp = next
  }
}

function getOperationCorruptionSnapshot(db: Database.Database): NonCanonicalOperationEntry[] {
  const stamp = readSqliteTableSnapshotStamp(db, 'operations')
  const cached = operationCorruptionSnapshots.get(db)
  if (cached && sameSqliteDbSnapshotStamp(cached.stamp, stamp)) {
    return cached.nonCanonical
  }
  const nonCanonical: NonCanonicalOperationEntry[] = []
  for (const row of db
    .prepare(
      `SELECT typeof(operation_key) AS key_type,
              CAST(operation_key AS BLOB) AS operation_key,
              operation_id,
              CASE WHEN (${AMBIGUOUS_AGENT_SESSION_OPERATION_JSON_SQL}) THEN 1 ELSE 0 END AS ambiguous,
              CAST(row_json AS BLOB) AS row_json
       FROM agent_session_operations`
    )
    .all()) {
    const keyBytes = row.operation_key instanceof Uint8Array ? row.operation_key : null
    const key = row.key_type === 'text' ? decodeSqliteOperationKey(row.operation_key) : null
    const rawJson = decodeSqliteOperationKey(row.row_json)
    const amb = Number(row.ambiguous) === 1
    const parsed = amb ? null : parseOperationRowJson(rawJson)
    const canonical =
      key !== null &&
      !amb &&
      isReadableAgentSessionStoreOperation(key, parsed) &&
      typeof row.operation_id === 'string' &&
      row.operation_id === parsed.operationId
    if (!canonical) {
      nonCanonical.push({
        keyType: row.key_type,
        keyBytes,
        ...(amb ? { shadowedOperationIds: extractShadowedOperationIds(db, rawJson) } : {})
      })
    }
  }
  operationCorruptionSnapshots.set(db, { stamp, nonCanonical })
  return nonCanonical
}

/** Populates `operations` during full store load and seeds the snapshot corruption cache in one pass. */
export function loadAllOperationsForStoreLoad(
  db: Database.Database,
  operations: Map<string, AgentSessionOperationRow>
): void {
  const nonCanonical: NonCanonicalOperationEntry[] = []
  for (const row of db
    .prepare(
      `SELECT typeof(operation_key) AS key_type, CAST(operation_key AS BLOB) AS operation_key, operation_id,
              CASE WHEN (${AMBIGUOUS_AGENT_SESSION_OPERATION_JSON_SQL}) THEN 1 ELSE 0 END AS ambiguous,
              CAST(row_json AS BLOB) AS row_json
       FROM agent_session_operations ORDER BY rowid`
    )
    .all()) {
    const keyBytes = row.operation_key instanceof Uint8Array ? row.operation_key : null
    const key = row.key_type === 'text' ? decodeSqliteOperationKey(row.operation_key) : null
    const rawJson = decodeSqliteOperationKey(row.row_json)
    const amb = Number(row.ambiguous) === 1
    const parsed = amb ? null : parseOperationRowJson(rawJson)
    if (key !== null && isReadableAgentSessionStoreOperation(key, parsed)) {
      operations.set(key, parsed)
      if (typeof row.operation_id !== 'string' || row.operation_id !== parsed.operationId) {
        nonCanonical.push({ keyType: row.key_type, keyBytes })
      }
    } else {
      nonCanonical.push({
        keyType: row.key_type,
        keyBytes,
        ...(amb ? { shadowedOperationIds: extractShadowedOperationIds(db, rawJson) } : {})
      })
    }
  }
  seedOperationCorruptionSnapshot(db, nonCanonical)
}

/** Loads matching operation rows strictly by persisted key bytes; throws on unreadable rows. */
export function loadJournalWriterOperations(
  db: Database.Database,
  identity: { allCallers?: boolean; operationId?: string; operationKey?: string }
): { operationKeys: string[]; operations: Map<string, AgentSessionOperationRow> } {
  const operationKeys: string[] = []
  if (identity.allCallers && identity.operationId !== undefined) {
    for (const row of db
      .prepare(
        `SELECT typeof(operation_key) AS key_type, CAST(operation_key AS BLOB) AS operation_key
         FROM agent_session_operations
         WHERE operation_id = ?`
      )
      .all(identity.operationId)) {
      const decoded = row.key_type === 'text' ? decodeSqliteOperationKey(row.operation_key) : null
      if (decoded === null) {
        throw new Error('agent_session_store_operation_unreadable')
      }
      if (!operationKeys.includes(decoded)) {
        operationKeys.push(decoded)
      }
    }
    const suffixBytes = Buffer.from(`\u0000${identity.operationId}`, 'utf8')
    const suffixLen = suffixBytes.byteLength
    for (const entry of getOperationCorruptionSnapshot(db)) {
      if (entry.shadowedOperationIds?.has(identity.operationId)) {
        throw new Error('agent_session_store_operation_unreadable')
      }
      if (
        entry.keyBytes !== null &&
        entry.keyBytes.byteLength >= suffixLen &&
        Buffer.compare(
          entry.keyBytes.subarray(entry.keyBytes.byteLength - suffixLen),
          suffixBytes
        ) === 0
      ) {
        const decoded = entry.keyType === 'text' ? decodeSqliteOperationKey(entry.keyBytes) : null
        if (decoded === null) {
          throw new Error('agent_session_store_operation_unreadable')
        }
        if (!operationKeys.includes(decoded)) {
          operationKeys.push(decoded)
        }
      }
    }
  }
  if (identity.operationKey && !operationKeys.includes(identity.operationKey)) {
    operationKeys.push(identity.operationKey)
  }
  const operations = new Map<string, AgentSessionOperationRow>()
  const selectRow = db.prepare(
    `SELECT typeof(operation_key) AS key_type,
            CASE WHEN NOT (${AMBIGUOUS_AGENT_SESSION_OPERATION_JSON_SQL})
              THEN CAST(row_json AS BLOB) ELSE NULL END AS row_json
     FROM agent_session_operations
     WHERE operation_key IN (?, ?)`
  )
  for (const key of operationKeys) {
    const rows = selectRow.all(key, Buffer.from(key, 'utf8'))
    if (rows.length === 0) {
      continue
    }
    if (rows.length > 1 || rows[0].key_type !== 'text') {
      throw new Error('agent_session_store_operation_unreadable')
    }
    const saved = parseOperationRowJson(decodeSqliteOperationKey(rows[0].row_json))
    if (!isReadableAgentSessionStoreOperation(key, saved)) {
      throw new Error('agent_session_store_operation_unreadable')
    }
    operations.set(key, saved)
  }
  return { operationKeys, operations }
}

/** Unknown schemas remain saved without hiding readable expired rows behind them. */
export function pruneJournalWriterOperations(db: Database.Database, now: number): string[] {
  const matched: MatchedOperation[] = []
  let after: PruneCursor | undefined
  while (matched.length < PRUNE_BATCH_SIZE) {
    const rows = db
      .prepare(
        `SELECT CAST(rowid AS TEXT) AS rowid_text,
                typeof(operation_key) AS key_type,
                CAST(operation_key AS BLOB) AS operation_key,
                CASE WHEN NOT (${AMBIGUOUS_AGENT_SESSION_OPERATION_JSON_SQL})
                  THEN CAST(row_json AS BLOB) ELSE NULL END AS row_json,
                expires_at
         FROM agent_session_operations
         WHERE typeof(expires_at) IN ('integer', 'real')
           AND expires_at >= -9007199254740991
           AND expires_at <= 9007199254740991
           AND expires_at <= ?
           AND operation_key IS NOT NULL
           ${after ? 'AND (expires_at, CAST(operation_key AS BLOB), rowid) > (?, ?, CAST(? AS INTEGER))' : ''}
         ORDER BY expires_at, CAST(operation_key AS BLOB), rowid
         LIMIT ${PRUNE_BATCH_SIZE}`
      )
      .all(now, ...(after ? [after.expiresAt, after.keyBytes, after.rowidText] : []))
    for (const row of rows) {
      if (!(row.operation_key instanceof Uint8Array) || typeof row.rowid_text !== 'string') {
        continue
      }
      const rowidText = row.rowid_text
      const expiresAt = Number(row.expires_at)
      after = { expiresAt, keyBytes: row.operation_key, rowidText }
      if (row.key_type !== 'text') {
        continue
      }
      const key = decodeSqliteOperationKey(row.operation_key)
      if (key === null) {
        continue
      }
      const parsed = parseOperationRowJson(decodeSqliteOperationKey(row.row_json))
      if (
        parsed !== null &&
        isReadableAgentSessionStoreOperation(key, parsed) &&
        parsed.expiresAt <= now
      ) {
        matched.push({ rowidText, keyBytes: row.operation_key, key })
        if (matched.length === PRUNE_BATCH_SIZE) {
          break
        }
      }
    }
    if (rows.length < PRUNE_BATCH_SIZE) {
      break
    }
  }
  if (matched.length > 0) {
    const priorStamp = readSqliteTableSnapshotStamp(db, 'operations')
    const remove = db.prepare(
      "DELETE FROM agent_session_operations WHERE rowid = CAST(? AS INTEGER) AND typeof(operation_key) = 'text' AND CAST(operation_key AS BLOB) = ?"
    )
    for (const item of matched) {
      remove.run(item.rowidText, item.keyBytes)
    }
    advanceCleanOperationSnapshotStamp(db, priorStamp)
    if (!priorStamp.tracked) {
      advanceCleanRecordSnapshotStamp(db, priorStamp)
      advanceNonTabSnapshotTotalChanges(db, priorStamp)
    }
  }
  return matched.map((item) => item.key)
}
