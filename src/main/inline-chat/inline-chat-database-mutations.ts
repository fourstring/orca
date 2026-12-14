import { sqliteSchemaAccess } from '../sqlite/sqlite-schema-write-floor'
import type SyncDatabase from '../sqlite/sync-database'
import {
  selectAnchorById,
  selectRemotesForAnchor,
  selectThreadById,
  selectThreadBySessionId,
  selectThreadsForAnchor
} from './inline-chat-database-queries'
import {
  INLINE_CHAT_MIGRATIONS,
  readDbCreatedAt,
  refreshInlineChatDatabaseSchemaAccess,
  type InlineChatDatabaseOpenSnapshot
} from './inline-chat-database-schema'
import {
  InlineChatDatabaseReadOnlyError,
  InlineChatDatabaseReplacedError,
  type DeleteAnchorResult,
  type DeleteThreadResult,
  type InlineChatThreadRecord
} from './inline-chat-database-types'

export function renameThreadInTx(
  db: SyncDatabase,
  threadId: string,
  title: string,
  updatedAt: number,
  onlyIfBlank = false
): InlineChatThreadRecord | null {
  if (onlyIfBlank) {
    const current = selectThreadById(db, threadId)
    if (!current || current.title.trim().length > 0) {
      return null
    }
    const result = db
      .prepare(
        'UPDATE inline_chat_threads SET title = ?, updated_at = ? WHERE id = ? AND title = ?'
      )
      .run(title, updatedAt, threadId, current.title)
    return Number(result.changes) === 0 ? null : selectThreadById(db, threadId)
  }
  const result = db
    .prepare('UPDATE inline_chat_threads SET title = ?, updated_at = ? WHERE id = ?')
    .run(title, updatedAt, threadId)
  if (Number(result.changes) === 0) {
    return null
  }
  return selectThreadById(db, threadId)
}

export function updateThreadDeliveredInstructionsInTx(
  db: SyncDatabase,
  threadId: string,
  deliveredInstructionsKey: string | null,
  deliveredInstructionsContext: string | null,
  updatedAt: number
): boolean {
  const result = db
    .prepare(
      `UPDATE inline_chat_threads
       SET delivered_instructions_key = ?,
           delivered_instructions_context = ?,
           updated_at = ?
       WHERE id = ?`
    )
    .run(deliveredInstructionsKey, deliveredInstructionsContext, updatedAt, threadId)
  return Number(result.changes) > 0
}

function deleteLoadedThreadInTx(
  db: SyncDatabase,
  thread: InlineChatThreadRecord | null
): DeleteThreadResult {
  if (!thread) {
    return {
      deleted: false,
      anchorId: null,
      sessionId: null,
      anchorDeleted: false,
      anchorFilePath: null,
      repoCommonDirKey: null,
      remoteKeys: []
    }
  }
  const anchor = selectAnchorById(db, thread.anchorId)
  const remoteKeys = anchor ? selectRemotesForAnchor(db, anchor.id) : []
  db.prepare('DELETE FROM inline_chat_threads WHERE id = ?').run(thread.id)
  const countRow = db
    .prepare('SELECT COUNT(*) AS count FROM inline_chat_threads WHERE anchor_id = ?')
    .get(thread.anchorId)
  const remainingCount = Number(countRow?.count ?? 0)
  let anchorDeleted = false
  if (remainingCount === 0) {
    const deleteAnchorResult = db
      .prepare('DELETE FROM inline_chat_anchors WHERE id = ?')
      .run(thread.anchorId)
    anchorDeleted = Number(deleteAnchorResult.changes) > 0
  }
  return {
    deleted: true,
    anchorId: thread.anchorId,
    sessionId: thread.sessionId,
    anchorDeleted,
    anchorFilePath: anchor?.anchorFilePath ?? null,
    repoCommonDirKey: anchor?.repoCommonDirKey ?? null,
    remoteKeys
  }
}

export function deleteThreadInTx(db: SyncDatabase, threadId: string): DeleteThreadResult {
  return deleteLoadedThreadInTx(db, selectThreadById(db, threadId))
}

export function deleteThreadBySessionIdInTx(
  db: SyncDatabase,
  sessionId: string
): DeleteThreadResult {
  return deleteLoadedThreadInTx(db, selectThreadBySessionId(db, sessionId))
}

// T2.3b diffs returned deletedSessionIds to roll back any threads inserted after pre-delete deleteOrcaChat.
export function deleteAnchorInTx(db: SyncDatabase, anchorId: string): DeleteAnchorResult {
  const anchor = selectAnchorById(db, anchorId)
  if (!anchor) {
    return {
      deleted: false,
      anchorFilePath: null,
      repoCommonDirKey: null,
      remoteKeys: [],
      deletedThreadIds: [],
      deletedSessionIds: []
    }
  }
  const remoteKeys = selectRemotesForAnchor(db, anchorId)
  const threads = selectThreadsForAnchor(db, anchorId)
  db.prepare('DELETE FROM inline_chat_anchors WHERE id = ?').run(anchorId)
  return {
    deleted: true,
    anchorFilePath: anchor.anchorFilePath,
    repoCommonDirKey: anchor.repoCommonDirKey,
    remoteKeys,
    deletedThreadIds: threads.map((thread) => thread.id),
    deletedSessionIds: threads.map((thread) => thread.sessionId)
  }
}

function assertExpectedWatermark(
  liveDbCreatedAt: number | null,
  expectedDbCreatedAt: number | null | undefined
): void {
  if (
    expectedDbCreatedAt !== undefined &&
    expectedDbCreatedAt !== null &&
    liveDbCreatedAt !== expectedDbCreatedAt
  ) {
    throw new InlineChatDatabaseReplacedError('Inline chat database logical identity changed')
  }
}

function readLiveWatermarkForState(
  db: SyncDatabase,
  state: InlineChatDatabaseOpenSnapshot
): number | null {
  try {
    return readDbCreatedAt(db)
  } catch (error) {
    if (error instanceof InlineChatDatabaseReplacedError) {
      state.dbCreatedAt = null
    }
    throw error
  }
}

function refreshSchemaAccessForState(
  db: SyncDatabase,
  state: InlineChatDatabaseOpenSnapshot,
  now: () => number,
  options?: { allowWriteMigration?: boolean }
): void {
  try {
    Object.assign(
      state,
      refreshInlineChatDatabaseSchemaAccess(db, state.schemaAccess, state.dbCreatedAt, now, options)
    )
  } catch (error) {
    if (error instanceof InlineChatDatabaseReplacedError) {
      state.dbCreatedAt = null
    }
    throw error
  }
}

function assertLiveWatermarkMatchesState(
  db: SyncDatabase,
  state: InlineChatDatabaseOpenSnapshot,
  expectedDbCreatedAt: number | null | undefined
): void {
  const liveDbCreatedAt = readLiveWatermarkForState(db, state)
  if (
    expectedDbCreatedAt !== undefined &&
    expectedDbCreatedAt !== null &&
    liveDbCreatedAt !== expectedDbCreatedAt
  ) {
    state.dbCreatedAt = liveDbCreatedAt
    throw new InlineChatDatabaseReplacedError('Inline chat database logical identity changed')
  }
}

/** Executes a write inside BEGIN IMMEDIATE after verifying live write-floor and logical watermark inside the transaction. */
export function runInlineChatWriteTransaction<T>(params: {
  db: SyncDatabase
  state: InlineChatDatabaseOpenSnapshot
  now: () => number
  expectedDbCreatedAt: number | null | undefined
  write: () => T
}): T {
  const { db, state, now, expectedDbCreatedAt, write } = params
  assertLiveWatermarkMatchesState(db, state, expectedDbCreatedAt)
  refreshSchemaAccessForState(db, state, now)
  assertExpectedWatermark(state.dbCreatedAt, expectedDbCreatedAt)
  if (state.schemaAccess === 'read-only') {
    throw new InlineChatDatabaseReadOnlyError()
  }
  db.exec('BEGIN IMMEDIATE')
  try {
    if (sqliteSchemaAccess(db, INLINE_CHAT_MIGRATIONS.length) === 'read-only') {
      db.exec('ROLLBACK')
      state.schemaAccess = 'read-only'
      db.pragma('query_only = ON')
      throw new InlineChatDatabaseReadOnlyError()
    }
    state.dbCreatedAt = readLiveWatermarkForState(db, state)
    assertExpectedWatermark(state.dbCreatedAt, expectedDbCreatedAt)
    const result = write()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) {
      db.exec('ROLLBACK')
    }
    throw error
  }
}

/** Atomically checks live writable schema access, persisted watermark, and thread lookup inside one SQLite snapshot. */
export function readThreadBySessionIdWritableInSnapshot(params: {
  db: SyncDatabase
  state: InlineChatDatabaseOpenSnapshot
  now: () => number
  sessionId: string
  expectedDbCreatedAt: number | null | undefined
}): InlineChatThreadRecord | null {
  const { db, state, now, sessionId, expectedDbCreatedAt } = params
  // Transition read-only -> writable (query_only = OFF + migrations) before starting the snapshot transaction.
  if (state.schemaAccess === 'read-only') {
    assertLiveWatermarkMatchesState(db, state, expectedDbCreatedAt)
    refreshSchemaAccessForState(db, state, now, { allowWriteMigration: true })
    assertExpectedWatermark(state.dbCreatedAt, expectedDbCreatedAt)
    if (state.schemaAccess === 'read-only') {
      throw new InlineChatDatabaseReadOnlyError()
    }
  }
  db.exec('BEGIN DEFERRED')
  try {
    const liveAccess = sqliteSchemaAccess(db, INLINE_CHAT_MIGRATIONS.length)
    const liveDbCreatedAt = readLiveWatermarkForState(db, state)
    state.schemaAccess = liveAccess
    state.dbCreatedAt = liveDbCreatedAt
    if (liveAccess === 'read-only') {
      db.exec('COMMIT')
      db.pragma('query_only = ON')
      throw new InlineChatDatabaseReadOnlyError()
    }
    assertExpectedWatermark(liveDbCreatedAt, expectedDbCreatedAt)
    const thread = selectThreadBySessionId(db, sessionId)
    db.exec('COMMIT')
    return thread
  } catch (error) {
    if (db.isTransaction) {
      db.exec('ROLLBACK')
    }
    throw error
  }
}
