import type { AgentSessionOperationRow } from '../../../shared/agent-session/lifecycle/operations/agent-session-operation-ledger'
import type Database from '../../sqlite/sync-database'
import {
  AMBIGUOUS_AGENT_SESSION_OPERATION_JSON_SQL,
  decodeSqliteOperationKey
} from '../../runtime/agent-session/records/agent-session-records-changed'
import { isReadableAgentSessionStoreOperation } from '../../runtime/agent-session/records/agent-session-store-row-rules'

const PRUNE_BATCH_SIZE = 128

type PruneCursor = { expiresAt: number; keyBytes: Uint8Array; rowid: number }
type MatchedOperation = { rowid: number; keyBytes: Uint8Array; key: string }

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

/** Loads matching operation rows strictly by persisted key bytes; throws on unreadable rows. */
export function loadJournalWriterOperations(
  db: Database.Database,
  identity: { allCallers?: boolean; operationId?: string; operationKey?: string }
): { operationKeys: string[]; operations: Map<string, AgentSessionOperationRow> } {
  const operationKeys: string[] = []
  if (identity.allCallers && identity.operationId !== undefined) {
    const suffixBytes = Buffer.from(`\u0000${identity.operationId}`, 'utf8')
    const suffixLen = suffixBytes.byteLength
    for (const row of db
      .prepare(
        `SELECT typeof(operation_key) AS key_type, CAST(operation_key AS BLOB) AS operation_key
         FROM agent_session_operations
         WHERE operation_id = ?
            OR (length(CAST(operation_key AS BLOB)) >= ?
                AND substr(CAST(operation_key AS BLOB), length(CAST(operation_key AS BLOB)) - ? + 1) = ?)`
      )
      .all(identity.operationId, suffixLen, suffixLen, suffixBytes)) {
      const decoded = row.key_type === 'text' ? decodeSqliteOperationKey(row.operation_key) : null
      if (decoded === null) {
        throw new Error('agent_session_store_operation_unreadable')
      }
      if (!operationKeys.includes(decoded)) {
        operationKeys.push(decoded)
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
     WHERE operation_key = ?1 OR CAST(operation_key AS BLOB) = CAST(?1 AS BLOB)`
  )
  for (const key of operationKeys) {
    const rows = selectRow.all(key)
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
        `SELECT rowid,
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
           ${after ? 'AND (expires_at, CAST(operation_key AS BLOB), rowid) > (?, ?, ?)' : ''}
         ORDER BY expires_at, CAST(operation_key AS BLOB), rowid
         LIMIT ${PRUNE_BATCH_SIZE}`
      )
      .all(now, ...(after ? [after.expiresAt, after.keyBytes, after.rowid] : []))
    for (const row of rows) {
      if (!(row.operation_key instanceof Uint8Array)) {
        continue
      }
      const rowid = Number(row.rowid)
      const expiresAt = Number(row.expires_at)
      after = { expiresAt, keyBytes: row.operation_key, rowid }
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
        matched.push({ rowid, keyBytes: row.operation_key, key })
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
    const remove = db.prepare(
      "DELETE FROM agent_session_operations WHERE rowid = ? AND typeof(operation_key) = 'text' AND CAST(operation_key AS BLOB) = ?"
    )
    for (const item of matched) {
      remove.run(item.rowid, item.keyBytes)
    }
  }
  return matched.map((item) => item.key)
}
