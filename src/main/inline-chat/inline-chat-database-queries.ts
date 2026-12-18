import { createHash } from 'node:crypto'
import type {
  InlineChatAnchorKind,
  InlineChatUncommittedSource
} from '../../shared/inline-chat/inline-chat-types'
import type SyncDatabase from '../sqlite/sync-database'
import type { SqliteBindings, SqliteRow } from '../sqlite/sqlite-statement'
import {
  decodeAnchorRow,
  decodeThreadRow,
  decodeTrackingRow,
  readStrictIdentityColumn
} from './inline-chat-database-rows'
import {
  INLINE_CHAT_ANCHOR_COLUMNS,
  INLINE_CHAT_THREAD_COLUMNS,
  INLINE_CHAT_TRACKING_COLUMNS
} from './inline-chat-database-schema'
import type {
  InlineChatAnchorRecord,
  InlineChatAnchorTrackingRecord,
  InlineChatDedupKeyInput,
  InlineChatThreadRecord
} from './inline-chat-database-types'

export type CrossCloneAnchorLookupCriteria = {
  repoCommonDirKey: string
  remoteKeys: readonly string[]
  anchorKind: InlineChatAnchorKind
  originCommitSha: string | null
  baseCommitSha: string | null
  ownerWorktreeKey: string | null
  uncommittedSource: InlineChatUncommittedSource | null
  anchorFilePath: string
  startLine: number
  startCol: number
  endLine: number
  endCol: number
  selectedVisibleText: string | null
  visibleTextOccurrence: number | null
  selectedLinesSha256: string
  excludeAnchorId?: string
}

export const normalizeRemoteKeys = (remoteKeys: readonly string[]): string[] =>
  [...new Set(remoteKeys.filter((key) => key.length > 0))].sort()

export const placeholders = (count: number): string =>
  Array.from({ length: count }, () => '?').join(', ')

export function buildSymmetricalRepoWhereClause(
  alias: string,
  repoCommonDirKey: string,
  remoteKeys: readonly string[]
): { clause: string; bindings: SqliteBindings } {
  if (remoteKeys.length === 0) {
    return { clause: `${alias}.repo_common_dir_key = ?`, bindings: [repoCommonDirKey] }
  }
  // UNION + json_each uses idx_inline_anchors_common_dir and idx_inline_anchor_remotes_key without IN-arity limits.
  return {
    clause: `${alias}.id IN (
      SELECT id FROM inline_chat_anchors WHERE repo_common_dir_key = ?
      UNION
      SELECT r.anchor_id FROM inline_chat_anchor_remotes r
      WHERE r.remote_key IN (SELECT value FROM json_each(?))
    )`,
    bindings: [repoCommonDirKey, JSON.stringify(remoteKeys)]
  }
}

export function insertAnchorRemotes(
  db: SyncDatabase,
  anchorId: string,
  remoteKeys: readonly string[]
): number {
  const normalized = normalizeRemoteKeys(remoteKeys)
  if (normalized.length === 0) {
    return 0
  }
  const stmt = db.prepare(
    'INSERT OR IGNORE INTO inline_chat_anchor_remotes (anchor_id, remote_key) VALUES (?, ?)'
  )
  let inserted = 0
  for (const remoteKey of normalized) {
    inserted += Number(stmt.run(anchorId, remoteKey).changes)
  }
  return inserted
}

function selectSingleIdentityRow<T>(
  db: SyncDatabase,
  sql: string,
  column: string,
  id: string,
  decode: (row: SqliteRow) => T
): T | null {
  const rows = db.prepare(sql).all(id, Buffer.from(id, 'utf8'))
  if (rows.length === 0) {
    return null
  }
  if (rows.length > 1) {
    throw new Error(`Inline chat database identity column ${column} is ambiguous`)
  }
  return decode(rows[0]!)
}

export const selectAnchorById = (db: SyncDatabase, anchorId: string) =>
  selectSingleIdentityRow(
    db,
    `SELECT ${INLINE_CHAT_ANCHOR_COLUMNS} FROM inline_chat_anchors WHERE id IN (?, ?)`,
    'id',
    anchorId,
    decodeAnchorRow
  )

export function findAnchorByDedupKey(
  db: SyncDatabase,
  dedupKey: string,
  excludeAnchorId?: string
): InlineChatAnchorRecord | null {
  const row = excludeAnchorId
    ? db
        .prepare(
          `SELECT ${INLINE_CHAT_ANCHOR_COLUMNS} FROM inline_chat_anchors WHERE dedup_key = ? AND id != ?`
        )
        .get(dedupKey, excludeAnchorId)
    : db
        .prepare(
          `SELECT ${INLINE_CHAT_ANCHOR_COLUMNS} FROM inline_chat_anchors WHERE dedup_key = ?`
        )
        .get(dedupKey)
  return row ? decodeAnchorRow(row) : null
}

export function findMatchingAnchorAcrossClones(
  db: SyncDatabase,
  criteria: CrossCloneAnchorLookupCriteria
): InlineChatAnchorRecord | null {
  const remoteKeys =
    criteria.anchorKind === 'folder' ? [] : normalizeRemoteKeys(criteria.remoteKeys)
  const repoScope = buildSymmetricalRepoWhereClause('a', criteria.repoCommonDirKey, remoteKeys)
  const conditions = [repoScope.clause, 'a.anchor_kind = ?']
  const bindings: SqliteBindings = [...repoScope.bindings, criteria.anchorKind]

  if (criteria.anchorKind === 'commit') {
    conditions.push('a.origin_commit_sha IS ?')
    bindings.push(criteria.originCommitSha)
  } else if (criteria.anchorKind === 'uncommitted') {
    conditions.push(
      "a.uncommitted_state = 'active'",
      'a.uncommitted_source IS ?',
      'a.base_commit_sha IS ?',
      'a.owner_worktree_key IS ?',
      'a.selected_lines_sha256 = ?'
    )
    bindings.push(
      criteria.uncommittedSource,
      criteria.baseCommitSha,
      criteria.ownerWorktreeKey,
      criteria.selectedLinesSha256
    )
  } else {
    conditions.push('a.owner_worktree_key IS ?', 'a.selected_lines_sha256 = ?')
    bindings.push(criteria.ownerWorktreeKey, criteria.selectedLinesSha256)
  }

  conditions.push(
    'a.anchor_file_path = ? AND a.start_line = ? AND a.start_col = ? AND a.end_line = ? AND a.end_col = ? AND a.selected_visible_text IS ? AND a.visible_text_occurrence IS ?'
  )
  bindings.push(
    criteria.anchorFilePath,
    criteria.startLine,
    criteria.startCol,
    criteria.endLine,
    criteria.endCol,
    criteria.selectedVisibleText,
    criteria.visibleTextOccurrence
  )

  if (criteria.excludeAnchorId) {
    conditions.push('a.id != ?')
    bindings.push(criteria.excludeAnchorId)
  }

  const sql = `SELECT ${INLINE_CHAT_ANCHOR_COLUMNS}
    FROM inline_chat_anchors a
    WHERE ${conditions.join(' AND ')}
    ORDER BY a.created_at ASC, a.id ASC
    LIMIT 1`
  const row = db.prepare(sql).get(...bindings)
  return row ? decodeAnchorRow(row) : null
}

export function selectRemotesForAnchor(db: SyncDatabase, anchorId: string): string[] {
  return db
    .prepare(
      'SELECT remote_key FROM inline_chat_anchor_remotes WHERE anchor_id = ? ORDER BY remote_key ASC'
    )
    .all(anchorId)
    .map((row) => String(row.remote_key ?? ''))
    .filter((key) => key.length > 0)
}

export function selectTrackingForAnchor(
  db: SyncDatabase,
  anchorId: string,
  repoCommonDirKey: string
): InlineChatAnchorTrackingRecord[] {
  return db
    .prepare(
      `SELECT ${INLINE_CHAT_TRACKING_COLUMNS}
       FROM inline_chat_anchor_tracking
       WHERE anchor_id = ? AND repo_common_dir_key = ?
       ORDER BY updated_at DESC, branch_ref ASC`
    )
    .all(anchorId, repoCommonDirKey)
    .map(decodeTrackingRow)
}

export function selectTrackingForAnchors(
  db: SyncDatabase,
  anchorIds: readonly string[],
  repoCommonDirKey: string
): InlineChatAnchorTrackingRecord[] {
  if (anchorIds.length === 0) {
    return []
  }
  return db
    .prepare(
      `SELECT ${INLINE_CHAT_TRACKING_COLUMNS}
       FROM inline_chat_anchor_tracking
       WHERE repo_common_dir_key = ?
         AND anchor_id IN (SELECT value FROM json_each(?))
       ORDER BY anchor_id ASC, updated_at DESC, branch_ref ASC`
    )
    .all(repoCommonDirKey, JSON.stringify(anchorIds))
    .map(decodeTrackingRow)
}

export function selectThreadsForAnchor(
  db: SyncDatabase,
  anchorId: string
): InlineChatThreadRecord[] {
  return db
    .prepare(
      `SELECT ${INLINE_CHAT_THREAD_COLUMNS}
       FROM inline_chat_threads
       WHERE anchor_id = ?
       ORDER BY created_at ASC, id ASC`
    )
    .all(anchorId)
    .map(decodeThreadRow)
}

export const selectThreadById = (db: SyncDatabase, threadId: string) =>
  selectSingleIdentityRow(
    db,
    `SELECT ${INLINE_CHAT_THREAD_COLUMNS} FROM inline_chat_threads WHERE id IN (?, ?)`,
    'id',
    threadId,
    decodeThreadRow
  )

export const selectThreadBySessionId = (db: SyncDatabase, sessionId: string) =>
  selectSingleIdentityRow(
    db,
    `SELECT ${INLINE_CHAT_THREAD_COLUMNS} FROM inline_chat_threads WHERE session_id IN (?, ?)`,
    'session_id',
    sessionId,
    decodeThreadRow
  )

export function selectAllThreadSessionIds(db: SyncDatabase): string[] {
  return db
    .prepare(
      'SELECT CAST(session_id AS BLOB) AS session_id, typeof(session_id) AS session_id_type FROM inline_chat_threads ORDER BY created_at ASC, id ASC'
    )
    .all()
    .map((row) => readStrictIdentityColumn(row, 'session_id', 'session_id_type'))
}

export { MAX_TRUNK_TRACKING_ROWS_PER_ANCHOR_STORE } from './inline-chat-errors'

const sha256Hex = (value: string): string =>
  createHash('sha256').update(value, 'utf8').digest('hex')

/** Unique non-colliding dedup_key assigned to orphaned uncommitted anchors so active creates never attach onto them. */
export const computeOrphanedAnchorDedupKey = (anchorId: string): string =>
  sha256Hex(JSON.stringify(['orphaned', anchorId]))

export function computeInlineChatDedupKey(input: InlineChatDedupKeyInput): string {
  const commitOrBase =
    input.anchorKind === 'commit'
      ? input.originCommitSha
      : input.anchorKind === 'uncommitted'
        ? input.baseCommitSha
        : null
  const fields: (string | number | null)[] = [
    input.repoCommonDirKey,
    input.anchorKind,
    commitOrBase,
    input.ownerWorktreeKey,
    input.anchorFilePath,
    `${input.startLine}:${input.startCol}-${input.endLine}:${input.endCol}`,
    input.selectedVisibleText === null ? null : sha256Hex(input.selectedVisibleText),
    input.visibleTextOccurrence
  ]
  if (input.anchorKind === 'uncommitted') {
    fields.push(input.uncommittedSource ?? null, input.selectedLinesSha256 ?? '')
  } else if (input.anchorKind === 'folder') {
    fields.push(input.selectedLinesSha256 ?? '')
  }
  return sha256Hex(JSON.stringify(fields))
}
