// Worker-only read-only SQLite queries against agent-session-domain.db for inline-chat metadata,
// forgotten-chat tombstones, and provider-handle indexing.
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import { isSqliteAvailable } from '../../sqlite/sqlite-availability'
import SyncDatabase from '../../sqlite/sync-database'
import {
  FORGOTTEN_CHAT_META_PREFIX,
  type DomainDbStampConfirmResult,
  type DomainForgottenChatTombstonesReadResult,
  type DomainProviderHandleReadResult,
  type DomainProviderHandleRow,
  type DomainSessionMetadataReadResult
} from './inline-chat-db-worker-protocol'

const DOMAIN_READ_TIMEOUT_MS = 1_500
const QUERY_CHUNK_SIZE = 200

const hasSqliteTable = (db: SyncDatabase, tableName: string): boolean =>
  Boolean(
    db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName)
  )

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

function openReadOnlyDomainDb(domainDbPath: string): SyncDatabase {
  const db = new SyncDatabase(domainDbPath, {
    readonly: true,
    fileMustExist: true,
    timeout: DOMAIN_READ_TIMEOUT_MS
  })
  db.pragma('query_only = ON')
  return db
}

function forEachChunk(
  items: readonly string[],
  visit: (chunk: readonly string[], placeholders: string) => void
): void {
  for (let offset = 0; offset < items.length; offset += QUERY_CHUNK_SIZE) {
    const chunk = items.slice(offset, offset + QUERY_CHUNK_SIZE)
    visit(chunk, chunk.map(() => '?').join(', '))
  }
}

function closeDbWarning(db: SyncDatabase | null): string | undefined {
  try {
    db?.close()
    return undefined
  } catch (closeError) {
    return errorText(closeError)
  }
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
    db = openReadOnlyDomainDb(domainDbPath)
    if (missingProviders.length > 0 && hasSqliteTable(db, 'agent_session_records')) {
      forEachChunk(missingProviders, (chunk, placeholders) => {
        for (const row of db!
          .prepare(
            `SELECT session_id, json_extract(record_json, '$.provider') AS provider
             FROM agent_session_records
             WHERE session_id IN (${placeholders}) AND json_valid(record_json)`
          )
          .all(...chunk)) {
          if (typeof row.session_id === 'string' && typeof row.provider === 'string') {
            providers.push([row.session_id, row.provider])
          }
        }
      })
    }
    if (hasSqliteTable(db, 'journal_chat_state') && hasSqliteTable(db, 'journal_items')) {
      forEachChunk(sessionIds, (chunk, placeholders) => {
        for (const row of db!
          .prepare(
            `SELECT c.session_id AS session_id, COUNT(i.item_id) AS message_count
             FROM journal_chat_state AS c
             LEFT JOIN journal_items AS i
               ON i.session_id = c.session_id AND i.epoch = c.epoch
              AND i.hidden = 0 AND i.root = 1 AND i.kind = 'message'
              AND i.message_role IN ('user', 'assistant')
             WHERE c.session_id IN (${placeholders})
             GROUP BY c.session_id`
          )
          .all(...chunk)) {
          if (typeof row.session_id === 'string') {
            const count = Number(row.message_count ?? 0)
            messageCounts.push([row.session_id, Number.isFinite(count) ? Math.max(0, count) : 0])
          }
        }
      })
    }
  } catch (error) {
    warning = errorText(error)
  } finally {
    warning ??= closeDbWarning(db)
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
    db = openReadOnlyDomainDb(domainDbPath)
    if (!hasSqliteTable(db, 'agent_session_store_meta')) {
      return { tombstones: [] }
    }
    forEachChunk(sessionIds, (chunk, placeholders) => {
      const keys = chunk.map((id) => `${FORGOTTEN_CHAT_META_PREFIX}${id}`)
      for (const row of db!
        .prepare(`SELECT key FROM agent_session_store_meta WHERE key IN (${placeholders})`)
        .all(...keys)) {
        if (typeof row.key === 'string' && row.key.startsWith(FORGOTTEN_CHAT_META_PREFIX)) {
          tombstones.add(row.key.slice(FORGOTTEN_CHAT_META_PREFIX.length))
        }
      }
    })
  } catch (error) {
    return { tombstones: [], warning: errorText(error) }
  } finally {
    warning ??= closeDbWarning(db)
  }
  return warning ? { tombstones: [...tombstones], warning } : { tombstones: [...tombstones] }
}

const isMissingPathError = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')

function statOptionalSync(
  filePath: string
): { kind: 'missing' } | { kind: 'unreadable' } | { kind: 'present'; token: string } {
  try {
    const info = statSync(filePath, { bigint: true })
    return { kind: 'present', token: `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}` }
  } catch (error) {
    return isMissingPathError(error) ? { kind: 'missing' } : { kind: 'unreadable' }
  }
}

function readHeaderHexSync(
  filePath: string,
  maxBytes: number
): { kind: 'missing' } | { kind: 'unreadable' } | { kind: 'present'; hex: string } {
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const buf = Buffer.alloc(maxBytes)
    return {
      kind: 'present',
      hex: buf.subarray(0, readSync(fd, buf, 0, maxBytes, 0)).toString('hex')
    }
  } catch (error) {
    return isMissingPathError(error) ? { kind: 'missing' } : { kind: 'unreadable' }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Best-effort descriptor close.
      }
    }
  }
}

type DomainStampPassResult =
  | { kind: 'present'; fileStamp: string; snapshotStamp: string }
  | { kind: 'changed' }
  | { kind: 'unreadable'; reason: string }

function readStampPassSync(domainDbPath: string): DomainStampPassResult {
  const walPath = `${domainDbPath}-wal`
  const main = statOptionalSync(domainDbPath)
  const wal = statOptionalSync(walPath)
  if (main.kind !== 'present' || wal.kind === 'unreadable') {
    return { kind: 'unreadable', reason: 'Domain database file or WAL could not be inspected' }
  }
  const mainHdr = readHeaderHexSync(domainDbPath, 100)
  const walHdr =
    wal.kind === 'present' ? readHeaderHexSync(walPath, 32) : { kind: 'missing' as const }
  if (mainHdr.kind !== 'present' || walHdr.kind === 'unreadable') {
    return { kind: 'unreadable', reason: 'Domain database header could not be read' }
  }
  if (wal.kind === 'present' && walHdr.kind === 'missing') {
    return { kind: 'changed' }
  }
  const fileStamp = `${main.token}|${wal.kind === 'present' ? wal.token : ''}`
  return {
    kind: 'present',
    fileStamp,
    snapshotStamp: `${fileStamp}|${mainHdr.hex}|${walHdr.kind === 'present' ? walHdr.hex : ''}`
  }
}

function readCoherentDomainFileStampSync(domainDbPath: string): DomainStampPassResult {
  const before = readStampPassSync(domainDbPath)
  if (before.kind !== 'present') {
    return before
  }
  const after = readStampPassSync(domainDbPath)
  return after.kind !== 'present'
    ? after
    : after.snapshotStamp === before.snapshotStamp
      ? before
      : { kind: 'changed' }
}

/** Synchronously verifies that both main and `-wal` still match the expected snapshot stamp. */
export function confirmDomainDbStamp(
  domainDbPath: string,
  expectedFileStamp: string,
  expectedSnapshotStamp?: string
): DomainDbStampConfirmResult {
  const current = readCoherentDomainFileStampSync(domainDbPath)
  if (current.kind !== 'present') {
    return { kind: current.kind }
  }
  return current.fileStamp === expectedFileStamp &&
    (expectedSnapshotStamp === undefined || current.snapshotStamp === expectedSnapshotStamp)
    ? { kind: 'matched' }
    : { kind: 'changed' }
}

const CORRUPT_AGENT_RECORD_SQL = `SELECT 1 AS corrupt FROM agent_session_records
 WHERE typeof(session_id) != 'text' OR length(session_id) = 0 OR instr(CAST(session_id AS BLOB), X'00') > 0
    OR typeof(record_json) != 'text' OR instr(CAST(record_json AS BLOB), X'00') > 0
    OR NOT json_valid(record_json) OR json_type(record_json) != 'object'
    OR EXISTS (SELECT 1 FROM json_each(record_json)
      WHERE key IN ('purpose', 'provider', 'location', 'providerHandleChain', 'sessionId', 'schemaVersion')
      GROUP BY key HAVING COUNT(*) > 1)
    OR EXISTS (SELECT 1 FROM json_each(record_json)
      WHERE key = 'purpose' AND (type NOT IN ('null', 'text') OR (type = 'text' AND instr(CAST(value AS BLOB), X'00') > 0)))
 LIMIT 1`

const INLINE_CHAT_ROWS_SQL = `SELECT session_id, record_json FROM agent_session_records
 WHERE EXISTS (SELECT 1 FROM json_each(record_json) WHERE key = 'purpose' AND type = 'text' AND value = 'inline-chat')`

/** Reads raw `purpose = 'inline-chat'` rows from agent-session-domain.db; fails closed (`readable: false`) on any missing/corrupt/unreadable evidence or mid-read file change. */
export function readDomainProviderHandleRows(domainDbPath: string): DomainProviderHandleReadResult {
  const fail = (warning: string, changed?: boolean): DomainProviderHandleReadResult => ({
    readable: false,
    rows: [],
    ...(changed ? { changed: true } : {}),
    warning
  })
  if (!isSqliteAvailable()) {
    return fail('SQLite is unavailable')
  }
  const beforeStamp = readCoherentDomainFileStampSync(domainDbPath)
  if (beforeStamp.kind !== 'present') {
    return beforeStamp.kind === 'changed'
      ? fail('Domain database file changed before read', true)
      : fail(beforeStamp.reason)
  }
  let db: SyncDatabase | null = null
  try {
    db = openReadOnlyDomainDb(domainDbPath)
    db.exec('BEGIN DEFERRED')
    if (!hasSqliteTable(db, 'agent_session_records')) {
      return fail('Domain database is missing agent_session_records table')
    }
    if (db.prepare(CORRUPT_AGENT_RECORD_SQL).get()) {
      return fail('Domain database contains malformed agent_session_records row')
    }
    const rawRows = db.prepare(INLINE_CHAT_ROWS_SQL).all()
    db.exec('COMMIT')
    const rows: DomainProviderHandleRow[] = []
    for (const row of rawRows) {
      if (typeof row.session_id !== 'string' || typeof row.record_json !== 'string') {
        return fail('Domain database returned unexpected inline-chat row column types')
      }
      rows.push({ sessionId: row.session_id, recordJson: row.record_json })
    }
    const afterStamp = readCoherentDomainFileStampSync(domainDbPath)
    if (
      afterStamp.kind === 'changed' ||
      (afterStamp.kind === 'present' && afterStamp.snapshotStamp !== beforeStamp.snapshotStamp)
    ) {
      return fail('Domain database file changed during read', true)
    }
    if (afterStamp.kind === 'unreadable') {
      return fail(afterStamp.reason)
    }
    return {
      readable: true,
      rows,
      fileStamp: beforeStamp.fileStamp,
      snapshotStamp: beforeStamp.snapshotStamp
    }
  } catch (error) {
    return fail(errorText(error))
  } finally {
    if (db?.isTransaction) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // Best-effort read transaction rollback before closing.
      }
    }
    closeDbWarning(db)
  }
}
