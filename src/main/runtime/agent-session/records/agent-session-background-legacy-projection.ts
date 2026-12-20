// Bidirectional 0.6.0 <-> 0.7.0 background-session projection and baseline divergence reconciliation.

import { createHash } from 'node:crypto'
import type Database from '../../../sqlite/sync-database'
import { decodeStrictSqliteText } from './agent-session-records-changed'

/** Legacy JSON list of open chats with no tab; kept atomically projected for 0.6.0 downgrade compatibility. */
export const BACKGROUND_SESSIONS_META = 'background_sessions'
export const BACKGROUND_SESSIONS_OVERLAY_META = 'background_sessions_overlay'
/** Signature of `background_sessions` last projected by 0.7.0 so intervening 0.6.0 edits reconcile cleanly. */
export const BACKGROUND_SESSIONS_LEGACY_BASELINE_META = 'background_sessions_legacy_baseline'

const LEGACY_BACKGROUND_ABSENT_SIGNATURE = 'v1:absent'
const LEGACY_BACKGROUND_SIGNATURE_PATTERN = /^v1:(?:absent|sha256:[0-9a-f]{64})$/

const readMeta = (db: Database, key: string): unknown =>
  db.prepare('SELECT value FROM agent_session_store_meta WHERE key = ?').get(key)?.value

function writeMeta(db: Database, key: string, value: string | null): void {
  const sql =
    value === null
      ? 'DELETE FROM agent_session_store_meta WHERE key = ?1'
      : 'INSERT OR REPLACE INTO agent_session_store_meta (key, value) VALUES (?1, ?2)'
  db.prepare(sql).run(...(value === null ? [key] : [key, value]))
}

export function legacyBackgroundSignature(rawJson: string | null): string {
  if (rawJson === null) {
    return LEGACY_BACKGROUND_ABSENT_SIGNATURE
  }
  return `v1:sha256:${createHash('sha256').update(rawJson, 'utf8').digest('hex')}`
}

export function readLegacyPrimaryState(db: Database): {
  present: boolean
  raw: string | null
  ids: string[]
  corrupt: boolean
} {
  const row = db
    .prepare(
      'SELECT typeof(value) AS value_type, CAST(value AS BLOB) AS value_blob FROM agent_session_store_meta WHERE key = ?'
    )
    .get(BACKGROUND_SESSIONS_META)
  if (row === undefined) {
    return { present: false, raw: null, ids: [], corrupt: false }
  }
  const raw = decodeStrictSqliteText(row.value_type, row.value_blob)
  if (raw === null) {
    return { present: true, raw: null, ids: [], corrupt: true }
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed) || !parsed.every((id): id is string => typeof id === 'string')) {
      return { present: true, raw, ids: [], corrupt: true }
    }
    return { present: true, raw, ids: parsed, corrupt: false }
  } catch {
    return { present: true, raw, ids: [], corrupt: true }
  }
}

export function readLegacyDivergence(db: Database): {
  diverged: boolean
  legacyIds: string[]
  primaryCorrupt: boolean
} {
  const primary = readLegacyPrimaryState(db)
  const rawBaseline = readMeta(db, BACKGROUND_SESSIONS_LEGACY_BASELINE_META)
  if (
    typeof rawBaseline !== 'string' ||
    !LEGACY_BACKGROUND_SIGNATURE_PATTERN.test(rawBaseline) ||
    primary.corrupt
  ) {
    return { diverged: false, legacyIds: primary.ids, primaryCorrupt: primary.corrupt }
  }
  const currentSig = legacyBackgroundSignature(primary.present ? primary.raw : null)
  return {
    diverged: currentSig !== rawBaseline,
    legacyIds: primary.ids,
    primaryCorrupt: false
  }
}

export function replaceBackgroundRows(db: Database, ids: readonly string[]): void {
  const desired = new Set(ids)
  const currentRows = db
    .prepare('SELECT session_id FROM agent_session_background')
    .all()
    .map((row) => String(row.session_id))
  const remove = db.prepare('DELETE FROM agent_session_background WHERE session_id = ?')
  for (const id of currentRows) {
    if (!desired.has(id)) {
      remove.run(id)
    }
  }
  const insert = db.prepare(
    'INSERT OR IGNORE INTO agent_session_background (session_id) VALUES (?)'
  )
  for (const id of desired) {
    insert.run(id)
  }
}

/** Atomically projects `agent_session_background` rows back to legacy `background_sessions` plus its baseline. */
export function projectBackgroundRowsToLegacyMeta(
  db: Database,
  options?: { preserveLegacyProjection?: boolean }
): void {
  if (options?.preserveLegacyProjection) {
    return
  }
  const primary = readLegacyPrimaryState(db)
  if (primary.corrupt) {
    return
  }
  const rows = db
    .prepare('SELECT session_id FROM agent_session_background ORDER BY session_id')
    .all()
    .map((row) => String(row.session_id))
  const nextRaw = rows.length > 0 ? JSON.stringify(rows) : null
  const nextSig = legacyBackgroundSignature(nextRaw)
  const currentRaw = primary.present ? primary.raw : null
  const currentBaseline = readMeta(db, BACKGROUND_SESSIONS_LEGACY_BASELINE_META)
  if (currentRaw !== nextRaw) {
    writeMeta(db, BACKGROUND_SESSIONS_META, nextRaw)
  }
  if (currentBaseline !== nextSig) {
    writeMeta(db, BACKGROUND_SESSIONS_LEGACY_BASELINE_META, nextSig)
  }
}

export function readStrictBackgroundLegacyBaseline(db: Database): {
  present: boolean
  signature: string | null
  unreadable: boolean
} {
  const sql = `SELECT typeof(key) AS key_type, CAST(key AS BLOB) AS key_blob,
    typeof(value) AS value_type, CAST(value AS BLOB) AS value_blob
    FROM agent_session_store_meta WHERE key IN (?, ?)`
  const rows = db
    .prepare(sql)
    .all(
      BACKGROUND_SESSIONS_LEGACY_BASELINE_META,
      Buffer.from(BACKGROUND_SESSIONS_LEGACY_BASELINE_META, 'utf8')
    )
  if (rows.length === 0) {
    return { present: false, signature: null, unreadable: false }
  }
  if (rows.length !== 1) {
    return { present: true, signature: null, unreadable: true }
  }
  const key = decodeStrictSqliteText(rows[0].key_type, rows[0].key_blob)
  const value = decodeStrictSqliteText(rows[0].value_type, rows[0].value_blob)
  if (
    key !== BACKGROUND_SESSIONS_LEGACY_BASELINE_META ||
    value === null ||
    !LEGACY_BACKGROUND_SIGNATURE_PATTERN.test(value)
  ) {
    return { present: true, signature: null, unreadable: true }
  }
  return { present: true, signature: value, unreadable: false }
}
