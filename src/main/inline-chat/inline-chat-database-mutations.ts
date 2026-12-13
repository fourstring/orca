import type SyncDatabase from '../sqlite/sync-database'
import {
  selectAnchorById,
  selectRemotesForAnchor,
  selectThreadById,
  selectThreadBySessionId,
  selectThreadsForAnchor
} from './inline-chat-database-queries'
import type {
  DeleteAnchorResult,
  DeleteThreadResult,
  InlineChatThreadRecord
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
