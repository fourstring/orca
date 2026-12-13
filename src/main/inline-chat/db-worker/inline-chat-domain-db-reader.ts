// Worker-only read-only SQLite queries against agent-session-domain.db for inline-chat metadata,
// forgotten-chat tombstones, and provider-handle indexing.
import { existsSync } from 'node:fs'
import { isSqliteAvailable } from '../../sqlite/sqlite-availability'
import SyncDatabase from '../../sqlite/sync-database'
import {
  FORGOTTEN_CHAT_META_PREFIX,
  type DomainForgottenChatTombstonesReadResult,
  type DomainProviderHandleReadResult,
  type DomainProviderHandleRow,
  type DomainSessionMetadataReadResult
} from './inline-chat-db-worker-protocol'

const DOMAIN_READ_TIMEOUT_MS = 1_500
const QUERY_CHUNK_SIZE = 200

function hasSqliteTable(db: SyncDatabase, tableName: string): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName)
  )
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function readDomainSessionMetadata(
  domainDbPath: string,
  sessionIds: readonly string[],
  missingProviders: readonly string[]
): DomainSessionMetadataReadResult {
  const providers: [string, string][] = []
  const messageCounts: [string, number][] = []
  if (sessionIds.length === 0 || !isSqliteAvailable() || !existsSync(domainDbPath)) {
    return { providers, messageCounts }
  }
  let db: SyncDatabase | null = null
  let warning: string | undefined
  try {
    db = new SyncDatabase(domainDbPath, {
      readonly: true,
      fileMustExist: true,
      timeout: DOMAIN_READ_TIMEOUT_MS
    })
    db.pragma('query_only = ON')
    const hasRecords = missingProviders.length > 0 && hasSqliteTable(db, 'agent_session_records')
    const hasJournal =
      hasSqliteTable(db, 'journal_chat_state') && hasSqliteTable(db, 'journal_items')

    if (hasRecords) {
      for (let offset = 0; offset < missingProviders.length; offset += QUERY_CHUNK_SIZE) {
        const chunk = missingProviders.slice(offset, offset + QUERY_CHUNK_SIZE)
        const placeholders = chunk.map(() => '?').join(', ')
        const rows = db
          .prepare(
            `SELECT session_id, json_extract(record_json, '$.provider') AS provider
             FROM agent_session_records
             WHERE session_id IN (${placeholders}) AND json_valid(record_json)`
          )
          .all(...chunk)
        for (const row of rows) {
          if (typeof row.session_id === 'string' && typeof row.provider === 'string') {
            providers.push([row.session_id, row.provider])
          }
        }
      }
    }

    if (hasJournal) {
      for (let offset = 0; offset < sessionIds.length; offset += QUERY_CHUNK_SIZE) {
        const chunk = sessionIds.slice(offset, offset + QUERY_CHUNK_SIZE)
        const placeholders = chunk.map(() => '?').join(', ')
        const rows = db
          .prepare(
            `SELECT c.session_id AS session_id, COUNT(i.item_id) AS message_count
             FROM journal_chat_state AS c
             LEFT JOIN journal_items AS i
               ON i.session_id = c.session_id
              AND i.epoch = c.epoch
              AND i.hidden = 0
              AND i.root = 1
              AND i.kind = 'message'
              AND i.message_role IN ('user', 'assistant')
             WHERE c.session_id IN (${placeholders})
             GROUP BY c.session_id`
          )
          .all(...chunk)
        for (const row of rows) {
          if (typeof row.session_id === 'string') {
            const count = Number(row.message_count ?? 0)
            messageCounts.push([row.session_id, Number.isFinite(count) ? Math.max(0, count) : 0])
          }
        }
      }
    }
  } catch (error) {
    warning = errorText(error)
  } finally {
    try {
      db?.close()
    } catch (closeError) {
      warning ??= errorText(closeError)
    }
  }
  return warning ? { providers, messageCounts, warning } : { providers, messageCounts }
}

/** Reads explicit `journal.forgotten-chat:<sessionId>` tombstones; fails closed with an empty list on error. */
export function readDomainForgottenChatTombstones(
  domainDbPath: string,
  sessionIds: readonly string[]
): DomainForgottenChatTombstonesReadResult {
  if (sessionIds.length === 0 || !isSqliteAvailable() || !existsSync(domainDbPath)) {
    return { tombstones: [] }
  }
  const tombstones = new Set<string>()
  let db: SyncDatabase | null = null
  let warning: string | undefined
  try {
    db = new SyncDatabase(domainDbPath, {
      readonly: true,
      fileMustExist: true,
      timeout: DOMAIN_READ_TIMEOUT_MS
    })
    db.pragma('query_only = ON')
    if (!hasSqliteTable(db, 'agent_session_store_meta')) {
      return { tombstones: [] }
    }
    for (let offset = 0; offset < sessionIds.length; offset += QUERY_CHUNK_SIZE) {
      const chunk = sessionIds.slice(offset, offset + QUERY_CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(', ')
      const keys = chunk.map((id) => `${FORGOTTEN_CHAT_META_PREFIX}${id}`)
      const rows = db
        .prepare(`SELECT key FROM agent_session_store_meta WHERE key IN (${placeholders})`)
        .all(...keys)
      for (const row of rows) {
        if (typeof row.key === 'string' && row.key.startsWith(FORGOTTEN_CHAT_META_PREFIX)) {
          tombstones.add(row.key.slice(FORGOTTEN_CHAT_META_PREFIX.length))
        }
      }
    }
  } catch (error) {
    return { tombstones: [], warning: errorText(error) }
  } finally {
    try {
      db?.close()
    } catch (closeError) {
      warning ??= errorText(closeError)
    }
  }
  return warning ? { tombstones: [...tombstones], warning } : { tombstones: [...tombstones] }
}

/** Reads raw `purpose = 'inline-chat'` rows from agent-session-domain.db; fails closed (`readable: false`) on any missing/corrupt/unreadable evidence. */
export function readDomainProviderHandleRows(domainDbPath: string): DomainProviderHandleReadResult {
  if (!isSqliteAvailable()) {
    return { readable: false, rows: [], warning: 'SQLite is unavailable' }
  }
  if (!existsSync(domainDbPath)) {
    return {
      readable: false,
      rows: [],
      warning: 'Domain database file is missing or inaccessible'
    }
  }
  let db: SyncDatabase | null = null
  try {
    db = new SyncDatabase(domainDbPath, {
      readonly: true,
      fileMustExist: true,
      timeout: DOMAIN_READ_TIMEOUT_MS
    })
    db.pragma('query_only = ON')
    if (!hasSqliteTable(db, 'agent_session_records')) {
      return {
        readable: false,
        rows: [],
        warning: 'Domain database is missing agent_session_records table'
      }
    }
    // Fail closed if any row cannot be parsed as a JSON object or has a non-text purpose field,
    // so corrupt inline-chat records can never silently drop out of the protected set.
    const corruptRow = db
      .prepare(
        `SELECT 1 AS corrupt FROM agent_session_records
         WHERE typeof(session_id) != 'text'
            OR length(session_id) = 0
            OR typeof(record_json) != 'text'
            OR NOT json_valid(record_json)
            OR json_type(record_json) != 'object'
            OR (
              json_type(record_json, '$.purpose') IS NOT NULL
              AND json_type(record_json, '$.purpose') NOT IN ('null', 'text')
            )
         LIMIT 1`
      )
      .get()
    if (corruptRow) {
      return {
        readable: false,
        rows: [],
        warning: 'Domain database contains malformed agent_session_records row'
      }
    }
    const rawRows = db
      .prepare(
        `SELECT session_id, record_json FROM agent_session_records
         WHERE json_extract(record_json, '$.purpose') = 'inline-chat'`
      )
      .all()
    const rows: DomainProviderHandleRow[] = []
    for (const row of rawRows) {
      if (typeof row.session_id !== 'string' || typeof row.record_json !== 'string') {
        return {
          readable: false,
          rows: [],
          warning: 'Domain database returned unexpected inline-chat row column types'
        }
      }
      rows.push({ sessionId: row.session_id, recordJson: row.record_json })
    }
    return { readable: true, rows }
  } catch (error) {
    return { readable: false, rows: [], warning: errorText(error) }
  } finally {
    try {
      db?.close()
    } catch {
      // Closing a read-only handle after failure does not change the fail-closed outcome.
    }
  }
}
