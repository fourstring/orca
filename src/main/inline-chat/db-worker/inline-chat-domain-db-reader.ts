// Worker-only read-only SQLite queries against agent-session-domain.db for inline-chat metadata,
// forgotten-chat tombstones, and provider-handle indexing.
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import {
  AMBIGUOUS_AGENT_SESSION_RECORD_SQL,
  decodeSqliteOperationKey
} from '../../runtime/agent-session/records/agent-session-record-rows'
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
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName)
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
  if (db?.isTransaction) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // Best-effort read transaction rollback before closing.
    }
  }
  try {
    db?.close()
    return undefined
  } catch (closeError) {
    return errorText(closeError)
  }
}

function runReadOnlyDomainQuery(
  domainDbPath: string,
  query: (db: SyncDatabase) => void
): { ok: boolean; warning?: string } {
  let db: SyncDatabase | null = null
  let ok = true
  let warning: string | undefined
  try {
    db = openReadOnlyDomainDb(domainDbPath)
    query(db)
  } catch (error) {
    ok = false
    warning = errorText(error)
  } finally {
    const closeWarning = closeDbWarning(db)
    warning ??= closeWarning
  }
  return warning ? { ok, warning } : { ok }
}

const MESSAGE_COUNT_SQL = (placeholders: string): string =>
  `SELECT c.session_id AS session_id, COUNT(i.item_id) AS message_count FROM journal_chat_state AS c
   LEFT JOIN journal_items AS i ON i.session_id = c.session_id AND i.epoch = c.epoch
    AND i.hidden = 0 AND i.root = 1 AND i.kind = 'message' AND i.message_role IN ('user', 'assistant')
   WHERE c.session_id IN (${placeholders}) GROUP BY c.session_id`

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
  const { warning } = runReadOnlyDomainQuery(domainDbPath, (db) => {
    if (missingProviders.length > 0 && hasSqliteTable(db, 'agent_session_records')) {
      forEachChunk(missingProviders, (chunk, placeholders) => {
        const sql = `SELECT session_id, json_extract(record_json, '$.provider') AS provider FROM agent_session_records WHERE session_id IN (${placeholders}) AND json_valid(record_json)`
        for (const row of db.prepare(sql).all(...chunk)) {
          if (typeof row.session_id === 'string' && typeof row.provider === 'string') {
            providers.push([row.session_id, row.provider])
          }
        }
      })
    }
    if (hasSqliteTable(db, 'journal_chat_state') && hasSqliteTable(db, 'journal_items')) {
      forEachChunk(sessionIds, (chunk, placeholders) => {
        for (const row of db.prepare(MESSAGE_COUNT_SQL(placeholders)).all(...chunk)) {
          if (typeof row.session_id === 'string') {
            const count = Number(row.message_count ?? 0)
            messageCounts.push([row.session_id, Number.isFinite(count) ? Math.max(0, count) : 0])
          }
        }
      })
    }
  })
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
  const { ok, warning } = runReadOnlyDomainQuery(domainDbPath, (db) => {
    if (!hasSqliteTable(db, 'agent_session_store_meta')) {
      return
    }
    forEachChunk(sessionIds, (chunk, placeholders) => {
      const keys = chunk.map((id) => `${FORGOTTEN_CHAT_META_PREFIX}${id}`)
      for (const row of db
        .prepare(`SELECT key FROM agent_session_store_meta WHERE key IN (${placeholders})`)
        .all(...keys)) {
        if (typeof row.key === 'string' && row.key.startsWith(FORGOTTEN_CHAT_META_PREFIX)) {
          tombstones.add(row.key.slice(FORGOTTEN_CHAT_META_PREFIX.length))
        }
      }
    })
  })
  const list = ok ? [...tombstones] : []
  return warning ? { tombstones: list, warning } : { tombstones: list }
}

const isMissingPathError = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')

type InspectedFile =
  | { kind: 'missing' }
  | { kind: 'changed' }
  | { kind: 'unreadable' }
  | { kind: 'present'; token: string; hex: string }

function inspectFileSync(filePath: string, maxBytes: number, includeMtime = true): InspectedFile {
  let token: string
  try {
    const info = statSync(filePath, { bigint: true })
    const base = `${info.dev}:${info.ino}:${info.size}`
    token = includeMtime ? `${base}:${info.mtimeNs}` : base
  } catch (error) {
    return isMissingPathError(error) ? { kind: 'missing' } : { kind: 'unreadable' }
  }
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const buf = Buffer.alloc(maxBytes)
    const hex = buf.subarray(0, readSync(fd, buf, 0, maxBytes, 0)).toString('hex')
    return { kind: 'present', token, hex }
  } catch (error) {
    return isMissingPathError(error) ? { kind: 'changed' } : { kind: 'unreadable' }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        /* Best-effort descriptor close. */
      }
    }
  }
}

type DomainStampPassResult =
  | { kind: 'present'; fileStamp: string; snapshotStamp: string }
  | { kind: 'changed' }
  | { kind: 'unreadable'; reason: string }

function readStampPassSync(domainDbPath: string): DomainStampPassResult {
  const main = inspectFileSync(domainDbPath, 100)
  const wal = inspectFileSync(`${domainDbPath}-wal`, 32)
  // Omit -shm mtimeNs: read-only WAL recovery rewrites identical header bytes while bumping mtimeNs.
  const shm = inspectFileSync(`${domainDbPath}-shm`, 96, false)
  if (
    main.kind === 'missing' ||
    main.kind === 'unreadable' ||
    wal.kind === 'unreadable' ||
    shm.kind === 'unreadable'
  ) {
    return { kind: 'unreadable', reason: 'Domain database file or WAL could not be inspected' }
  }
  if (main.kind === 'changed' || wal.kind === 'changed' || shm.kind === 'changed') {
    return { kind: 'changed' }
  }
  if (
    shm.kind === 'present' &&
    (shm.hex.length < 192 ||
      shm.hex.slice(0, 96) !== shm.hex.slice(96, 192) ||
      shm.hex.slice(24, 26) === '00')
  ) {
    return { kind: 'changed' }
  }
  const fileStamp = `${main.token}|${wal.kind === 'present' ? wal.token : ''}`
  const walHex = wal.kind === 'present' ? wal.hex : ''
  const shmPart = shm.kind === 'present' ? `${shm.token}|${shm.hex}` : '|'
  return {
    kind: 'present',
    fileStamp,
    snapshotStamp: `${fileStamp}|${main.hex}|${walHex}|${shmPart}`
  }
}

export function readCoherentDomainFileStampSync(domainDbPath: string): DomainStampPassResult {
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

/** Synchronously verifies that main, `-wal`, and `-shm` still match the expected snapshot stamp. */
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
 WHERE (${AMBIGUOUS_AGENT_SESSION_RECORD_SQL})
    OR EXISTS (SELECT 1 FROM json_each(record_json)
      WHERE key = 'purpose' AND (type NOT IN ('null', 'text') OR (type = 'text' AND instr(CAST(value AS BLOB), X'00') > 0)))
 LIMIT 1`

const DOMAIN_AGENT_ROWS_SQL = `SELECT CAST(session_id AS BLOB) AS session_id,
  CAST(record_json AS BLOB) AS record_json,
  EXISTS (SELECT 1 FROM json_each(record_json) WHERE key = 'purpose' AND type = 'text' AND value = 'inline-chat') AS is_inline
 FROM agent_session_records`

const decodeUtf8Blob = (value: unknown): string | null =>
  value instanceof Uint8Array ? decodeSqliteOperationKey(value) : null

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
    const rawRows = db.prepare(DOMAIN_AGENT_ROWS_SQL).all()
    db.exec('COMMIT')
    const rows: DomainProviderHandleRow[] = []
    for (const row of rawRows) {
      const sessionId = decodeUtf8Blob(row.session_id)
      const recordJson = decodeUtf8Blob(row.record_json)
      if (sessionId === null || recordJson === null) {
        return fail('Domain database contains invalid UTF-8 in agent_session_records row')
      }
      if (Number(row.is_inline) === 1) {
        rows.push({ sessionId, recordJson })
      }
    }
    const afterStamp = readCoherentDomainFileStampSync(domainDbPath)
    if (afterStamp.kind !== 'present' || afterStamp.snapshotStamp !== beforeStamp.snapshotStamp) {
      return afterStamp.kind === 'unreadable'
        ? fail(afterStamp.reason)
        : fail('Domain database file changed during read', true)
    }
    const { fileStamp, snapshotStamp } = beforeStamp
    return { readable: true, rows, fileStamp, snapshotStamp }
  } catch (error) {
    return fail(errorText(error))
  } finally {
    closeDbWarning(db)
  }
}
