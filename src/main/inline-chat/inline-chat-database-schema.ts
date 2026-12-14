import { hardenSqliteDatabaseFiles } from '../sqlite/harden-database-files'
import type SyncDatabase from '../sqlite/sync-database'
import {
  migrateSqliteSchema,
  sqliteSchemaAccess,
  type SqliteMigration,
  type SqliteSchemaAccess
} from '../sqlite/sqlite-schema-write-floor'
import { InlineChatDatabaseReplacedError } from './inline-chat-database-types'
import {
  readDbCreatedAtResult,
  readValidDbCreatedAtOrThrow,
  type InlineChatDbCreatedAtReadResult
} from './inline-chat-database-rows'
import {
  computeInlineChatDedupKey,
  computeOrphanedAnchorDedupKey,
  MAX_TRUNK_TRACKING_ROWS_PER_ANCHOR_STORE
} from './inline-chat-dedup-key'

export {
  computeInlineChatDedupKey,
  computeOrphanedAnchorDedupKey,
  MAX_TRUNK_TRACKING_ROWS_PER_ANCHOR_STORE,
  readDbCreatedAtResult,
  readValidDbCreatedAtOrThrow,
  type InlineChatDbCreatedAtReadResult
}

export const INLINE_CHAT_ANCHOR_COLUMNS = `
  CAST(id AS BLOB) AS id, typeof(id) AS id_type,
  dedup_key, repo_common_dir_key, anchor_kind, uncommitted_state, uncommitted_source,
  origin_commit_sha, origin_commit_subject, origin_commit_timestamp,
  base_commit_sha, owner_worktree_key, anchor_file_path,
  start_line, start_col, end_line, end_col,
  selected_raw_text, selected_visible_text, visible_text_occurrence,
  md_block_start_line, md_block_end_line,
  selected_lines_sha256, context_before, context_after,
  reanchored_history_json, created_at, updated_at
`

export const INLINE_CHAT_TRACKING_COLUMNS = `
  CAST(anchor_id AS BLOB) AS anchor_id, typeof(anchor_id) AS anchor_id_type,
  repo_common_dir_key, branch_ref, tracking_commit_sha,
  tracking_file_path, tracking_start_line, tracking_end_line, updated_at
`

export const INLINE_CHAT_THREAD_COLUMNS = `
  CAST(id AS BLOB) AS id, typeof(id) AS id_type,
  CAST(anchor_id AS BLOB) AS anchor_id, typeof(anchor_id) AS anchor_id_type,
  CAST(session_id AS BLOB) AS session_id, typeof(session_id) AS session_id_type,
  CAST(parent_thread_id AS BLOB) AS parent_thread_id, typeof(parent_thread_id) AS parent_thread_id_type,
  fork_source_item_id, fork_kind,
  origin_workspace_id, origin_worktree_identity_key, title,
  seed_context_json, delivered_instructions_key, delivered_instructions_context,
  created_at, updated_at
`

export const INLINE_CHAT_MIGRATIONS: readonly SqliteMigration[] = [
  {
    raisesWriteFloor: true,
    sql: `
CREATE TABLE IF NOT EXISTS inline_chat_anchors (
  id TEXT PRIMARY KEY,
  dedup_key TEXT NOT NULL UNIQUE,
  repo_common_dir_key TEXT NOT NULL,
  anchor_kind TEXT NOT NULL CHECK (anchor_kind IN ('commit', 'uncommitted', 'folder')),
  uncommitted_state TEXT NOT NULL DEFAULT 'active' CHECK (uncommitted_state IN ('active', 'orphaned')),
  uncommitted_source TEXT CHECK (uncommitted_source IS NULL OR uncommitted_source IN ('working-tree', 'index')),
  origin_commit_sha TEXT,
  origin_commit_subject TEXT,
  origin_commit_timestamp INTEGER,
  base_commit_sha TEXT,
  owner_worktree_key TEXT,
  anchor_file_path TEXT NOT NULL,
  start_line INTEGER NOT NULL CHECK (start_line >= 1),
  start_col INTEGER NOT NULL CHECK (start_col >= 1),
  end_line INTEGER NOT NULL CHECK (end_line >= start_line),
  end_col INTEGER NOT NULL CHECK (end_col >= 1),
  selected_raw_text TEXT NOT NULL,
  selected_visible_text TEXT,
  visible_text_occurrence INTEGER,
  md_block_start_line INTEGER,
  md_block_end_line INTEGER,
  selected_lines_sha256 TEXT NOT NULL,
  context_before TEXT NOT NULL DEFAULT '',
  context_after TEXT NOT NULL DEFAULT '',
  reanchored_history_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS inline_chat_anchor_remotes (
  anchor_id TEXT NOT NULL REFERENCES inline_chat_anchors(id) ON DELETE CASCADE,
  remote_key TEXT NOT NULL,
  PRIMARY KEY (anchor_id, remote_key)
);

CREATE TABLE IF NOT EXISTS inline_chat_anchor_tracking (
  anchor_id TEXT NOT NULL REFERENCES inline_chat_anchors(id) ON DELETE CASCADE,
  repo_common_dir_key TEXT NOT NULL,
  branch_ref TEXT NOT NULL CHECK (branch_ref LIKE 'refs/heads/%' OR branch_ref LIKE 'refs/remotes/%'),
  tracking_commit_sha TEXT NOT NULL,
  tracking_file_path TEXT NOT NULL,
  tracking_start_line INTEGER NOT NULL CHECK (tracking_start_line >= 1),
  tracking_end_line INTEGER NOT NULL CHECK (tracking_end_line >= tracking_start_line),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (anchor_id, repo_common_dir_key, branch_ref)
);

CREATE INDEX IF NOT EXISTS idx_inline_anchor_tracking_store
  ON inline_chat_anchor_tracking (repo_common_dir_key, anchor_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_inline_anchor_remotes_key
  ON inline_chat_anchor_remotes (remote_key, anchor_id);

CREATE INDEX IF NOT EXISTS idx_inline_anchors_common_dir
  ON inline_chat_anchors (repo_common_dir_key, anchor_file_path);

CREATE INDEX IF NOT EXISTS idx_inline_anchors_uncommitted
  ON inline_chat_anchors (owner_worktree_key, anchor_kind, uncommitted_state)
  WHERE anchor_kind = 'uncommitted' AND uncommitted_state = 'active';

CREATE TABLE IF NOT EXISTS inline_chat_threads (
  id TEXT PRIMARY KEY,
  anchor_id TEXT NOT NULL REFERENCES inline_chat_anchors(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL UNIQUE,
  parent_thread_id TEXT REFERENCES inline_chat_threads(id) ON DELETE SET NULL,
  fork_source_item_id TEXT,
  fork_kind TEXT NOT NULL CHECK (fork_kind IN ('root', 'native-fork', 'cross-worktree-branch')),
  origin_workspace_id TEXT NOT NULL,
  origin_worktree_identity_key TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  seed_context_json TEXT,
  delivered_instructions_key TEXT,
  delivered_instructions_context TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_inline_threads_anchor
  ON inline_chat_threads (anchor_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_inline_threads_session
  ON inline_chat_threads (session_id);
`
  }
]

export function migrateInlineChatDatabase(db: SyncDatabase): SqliteSchemaAccess {
  return migrateSqliteSchema(db, INLINE_CHAT_MIGRATIONS)
}

export type InlineChatDatabaseOpenSnapshot = {
  schemaAccess: SqliteSchemaAccess
  dbCreatedAt: number | null
}

export function readDbCreatedAt(db: SyncDatabase): number | null {
  return readValidDbCreatedAtOrThrow(db)
}

/** Writes immutable db_created_at into standard schema_meta on initial creation without overwriting existing or invalid watermarks. */
export function ensureInlineChatDbCreatedAt(
  db: SyncDatabase,
  nowMs: number,
  access: SqliteSchemaAccess
): number | null {
  const existing = readValidDbCreatedAtOrThrow(db)
  if (existing !== null || access === 'read-only') {
    return existing
  }
  const watermark = Math.trunc(nowMs)
  if (!Number.isSafeInteger(watermark) || watermark <= 0) {
    throw new InlineChatDatabaseReplacedError(
      'Inline chat database logical identity clock is invalid'
    )
  }
  db.exec('BEGIN IMMEDIATE')
  try {
    const insideTx = readValidDbCreatedAtOrThrow(db)
    if (insideTx !== null) {
      db.exec('COMMIT')
      return insideTx
    }
    db.prepare("INSERT OR IGNORE INTO schema_meta (key, value) VALUES ('db_created_at', ?)").run(
      watermark
    )
    const committed = readValidDbCreatedAtOrThrow(db) ?? watermark
    db.exec('COMMIT')
    return committed
  } catch (error) {
    if (db.isTransaction) {
      db.exec('ROLLBACK')
    }
    throw error
  }
}

/** Probes write-floor and optional logical watermark before any write pragma so newer, invalid, or replaced databases are never modified on open. */
export function bootstrapInlineChatDatabase(
  db: SyncDatabase,
  dbPath: string,
  now: () => number,
  options: { expectedDbCreatedAt?: number | null } = {}
): InlineChatDatabaseOpenSnapshot {
  db.pragma('busy_timeout = 5000')
  db.pragma('foreign_keys = ON')
  const preOpenCreatedAt = readValidDbCreatedAtOrThrow(db)
  if (
    options.expectedDbCreatedAt !== undefined &&
    options.expectedDbCreatedAt !== null &&
    preOpenCreatedAt !== options.expectedDbCreatedAt
  ) {
    throw new InlineChatDatabaseReplacedError('Inline chat database logical identity changed')
  }
  const probedAccess = sqliteSchemaAccess(db, INLINE_CHAT_MIGRATIONS.length)
  if (probedAccess === 'read-only') {
    db.pragma('query_only = ON')
    return { schemaAccess: 'read-only', dbCreatedAt: readValidDbCreatedAtOrThrow(db) }
  }
  db.pragma('journal_mode = WAL')
  const schemaAccess = migrateInlineChatDatabase(db)
  if (schemaAccess === 'read-only') {
    db.pragma('query_only = ON')
    return { schemaAccess: 'read-only', dbCreatedAt: readValidDbCreatedAtOrThrow(db) }
  }
  const dbCreatedAt = ensureInlineChatDbCreatedAt(db, now(), schemaAccess)
  if (
    options.expectedDbCreatedAt !== undefined &&
    options.expectedDbCreatedAt !== null &&
    dbCreatedAt !== options.expectedDbCreatedAt
  ) {
    throw new InlineChatDatabaseReplacedError('Inline chat database logical identity changed')
  }
  if (dbPath !== ':memory:') {
    hardenSqliteDatabaseFiles(dbPath)
  }
  return { schemaAccess, dbCreatedAt }
}

export function refreshInlineChatDatabaseSchemaAccess(
  db: SyncDatabase,
  currentAccess: SqliteSchemaAccess,
  currentDbCreatedAt: number | null,
  now: () => number,
  options: { allowWriteMigration?: boolean } = {}
): InlineChatDatabaseOpenSnapshot {
  const liveBeforeRefresh = readValidDbCreatedAtOrThrow(db)
  const probed = sqliteSchemaAccess(db, INLINE_CHAT_MIGRATIONS.length)
  if (probed === 'read-only') {
    if (currentAccess !== 'read-only' && !db.isTransaction) {
      db.pragma('query_only = ON')
    }
    return { schemaAccess: 'read-only', dbCreatedAt: liveBeforeRefresh }
  }
  if (currentAccess === 'read-only') {
    if (
      options.allowWriteMigration === false ||
      (currentDbCreatedAt !== null && liveBeforeRefresh !== currentDbCreatedAt)
    ) {
      return { schemaAccess: 'read-only', dbCreatedAt: liveBeforeRefresh }
    }
    db.pragma('query_only = OFF')
    try {
      const migrated = migrateInlineChatDatabase(db)
      if (migrated === 'read-only') {
        db.pragma('query_only = ON')
        return { schemaAccess: 'read-only', dbCreatedAt: readValidDbCreatedAtOrThrow(db) }
      }
      const dbCreatedAt =
        currentDbCreatedAt === null
          ? ensureInlineChatDbCreatedAt(db, now(), migrated)
          : readValidDbCreatedAtOrThrow(db)
      return { schemaAccess: migrated, dbCreatedAt }
    } catch (error) {
      try {
        db.pragma('query_only = ON')
      } catch {
        // Best-effort restore of read-only guard before rethrowing.
      }
      throw error
    }
  }
  return { schemaAccess: probed, dbCreatedAt: liveBeforeRefresh }
}

export function checkInlineChatDatabaseIntegrity(db: SyncDatabase): boolean {
  try {
    if (db.pragma('quick_check(1)', { simple: true }) !== 'ok') {
      return false
    }
    db.prepare('SELECT 1 FROM inline_chat_anchors LIMIT 1').get()
    db.prepare('SELECT 1 FROM inline_chat_anchor_remotes LIMIT 1').get()
    db.prepare('SELECT 1 FROM inline_chat_anchor_tracking LIMIT 1').get()
    db.prepare('SELECT 1 FROM inline_chat_threads LIMIT 1').get()
    return true
  } catch {
    return false
  }
}
