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
  type DeleteAnchorExpectedThread,
  type DeleteAnchorResult,
  type DeleteThreadExpected,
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

function deleteAnchorIfEmptyInTx(db: SyncDatabase, anchorId: string): boolean {
  const row = db
    .prepare('SELECT COUNT(*) AS count FROM inline_chat_threads WHERE anchor_id = ?')
    .get(anchorId)
  if (Number(row?.count ?? 0) !== 0) {
    return false
  }
  return (
    Number(db.prepare('DELETE FROM inline_chat_anchors WHERE id = ?').run(anchorId).changes) > 0
  )
}

const notDeletedThread = (conflict?: true): DeleteThreadResult => ({
  deleted: false,
  ...(conflict ? { conflict } : {}),
  anchorId: null,
  sessionId: null,
  anchorDeleted: false,
  anchorFilePath: null,
  repoCommonDirKey: null,
  remoteKeys: []
})

function deleteLoadedThreadInTx(
  db: SyncDatabase,
  thread: InlineChatThreadRecord | null
): DeleteThreadResult {
  if (!thread) {
    return notDeletedThread()
  }
  const anchor = selectAnchorById(db, thread.anchorId)
  const remoteKeys = anchor ? selectRemotesForAnchor(db, anchor.id) : []
  const deletedThread = db
    .prepare('DELETE FROM inline_chat_threads WHERE id = ? AND anchor_id = ? AND session_id = ?')
    .run(thread.id, thread.anchorId, thread.sessionId)
  if (Number(deletedThread.changes) === 0) {
    return notDeletedThread()
  }
  return {
    deleted: true,
    anchorId: thread.anchorId,
    sessionId: thread.sessionId,
    anchorDeleted: deleteAnchorIfEmptyInTx(db, thread.anchorId),
    anchorFilePath: anchor?.anchorFilePath ?? null,
    repoCommonDirKey: anchor?.repoCommonDirKey ?? null,
    remoteKeys
  }
}

export function deleteThreadInTx(
  db: SyncDatabase,
  threadId: string,
  expected?: DeleteThreadExpected
): DeleteThreadResult {
  const thread = selectThreadById(db, threadId)
  if (!thread) {
    return notDeletedThread()
  }
  const matches =
    (expected?.anchorId === undefined || thread.anchorId === expected.anchorId) &&
    (expected?.sessionId === undefined || thread.sessionId === expected.sessionId)
  if (!matches) {
    return notDeletedThread(true)
  }
  const result = deleteLoadedThreadInTx(db, thread)
  return !result.deleted && selectThreadById(db, threadId) !== null
    ? { ...result, conflict: true }
    : result
}

export const deleteThreadBySessionIdInTx = (
  db: SyncDatabase,
  sessionId: string
): DeleteThreadResult => deleteLoadedThreadInTx(db, selectThreadBySessionId(db, sessionId))

/** Removes the anchor directly when unfenced, or only the authorized `(id, sessionId)` threads and the anchor iff empty. */
export function deleteAnchorInTx(
  db: SyncDatabase,
  anchorId: string,
  expectedThreads?: readonly DeleteAnchorExpectedThread[]
): DeleteAnchorResult {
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
  let removedThreads = threads
  let deleted = false
  if (expectedThreads === undefined) {
    db.prepare('DELETE FROM inline_chat_anchors WHERE id = ?').run(anchorId)
    deleted = true
  } else {
    const expectedById = new Map(expectedThreads.map((entry) => [entry.id, entry.sessionId]))
    removedThreads = threads.filter((thread) => expectedById.get(thread.id) === thread.sessionId)
    const removeThread = db.prepare(
      'DELETE FROM inline_chat_threads WHERE id = ? AND anchor_id = ? AND session_id = ?'
    )
    for (const thread of removedThreads) {
      removeThread.run(thread.id, anchorId, thread.sessionId)
    }
    deleted = removedThreads.length === threads.length && deleteAnchorIfEmptyInTx(db, anchorId)
  }
  return {
    deleted,
    anchorFilePath: anchor.anchorFilePath,
    repoCommonDirKey: anchor.repoCommonDirKey,
    remoteKeys,
    deletedThreadIds: removedThreads.map((thread) => thread.id),
    deletedSessionIds: removedThreads.map((thread) => thread.sessionId)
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

function withWatermarkGuard<T>(state: InlineChatDatabaseOpenSnapshot, action: () => T): T {
  try {
    return action()
  } catch (error) {
    if (error instanceof InlineChatDatabaseReplacedError) {
      state.dbCreatedAt = null
    }
    throw error
  }
}

const refreshSchemaAccessForState = (
  db: SyncDatabase,
  state: InlineChatDatabaseOpenSnapshot,
  now: () => number,
  options?: { allowWriteMigration?: boolean }
) =>
  withWatermarkGuard(state, () =>
    Object.assign(
      state,
      refreshInlineChatDatabaseSchemaAccess(db, state.schemaAccess, state.dbCreatedAt, now, options)
    )
  )

function assertLiveWatermarkMatchesState(
  db: SyncDatabase,
  state: InlineChatDatabaseOpenSnapshot,
  expectedDbCreatedAt: number | null | undefined
): void {
  const liveDbCreatedAt = withWatermarkGuard(state, () => readDbCreatedAt(db))
  if (expectedDbCreatedAt != null && liveDbCreatedAt !== expectedDbCreatedAt) {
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
    state.dbCreatedAt = withWatermarkGuard(state, () => readDbCreatedAt(db))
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
    const liveDbCreatedAt = withWatermarkGuard(state, () => readDbCreatedAt(db))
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
