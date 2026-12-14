import type SyncDatabase from '../sqlite/sync-database'
import {
  buildSymmetricalRepoWhereClause,
  normalizeRemoteKeys,
  placeholders,
  selectAnchorById,
  selectRemotesForAnchor,
  selectThreadsForAnchor,
  selectTrackingForAnchor
} from './inline-chat-database-queries'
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
  InlineChatAnchorWithDetails,
  InlineChatThreadRecord
} from './inline-chat-database-types'

const SQL_IN_CHUNK_SIZE = 400

export function countAnchorsForRepoQuery(
  db: SyncDatabase,
  repoCommonDirKey: string,
  remoteKeys: readonly string[]
): number {
  const normalized = normalizeRemoteKeys(remoteKeys)
  const row =
    normalized.length === 0
      ? db
          .prepare(
            'SELECT COUNT(*) AS count FROM inline_chat_anchors WHERE repo_common_dir_key = ?'
          )
          .get(repoCommonDirKey)
      : db
          .prepare(
            `SELECT COUNT(*) AS count FROM (
               SELECT id FROM inline_chat_anchors WHERE repo_common_dir_key = ?
               UNION
               SELECT r.anchor_id FROM inline_chat_anchor_remotes r
               WHERE r.remote_key IN (SELECT value FROM json_each(?))
             )`
          )
          .get(repoCommonDirKey, JSON.stringify(normalized))
  const value = row?.count
  return typeof value === 'number' ? value : typeof value === 'bigint' ? Number(value) : 0
}

export function listActiveUncommittedAnchorsForWorktreeQuery(
  db: SyncDatabase,
  ownerWorktreeKey: string
): InlineChatAnchorRecord[] {
  return db
    .prepare(
      `SELECT ${INLINE_CHAT_ANCHOR_COLUMNS}
       FROM inline_chat_anchors
       WHERE owner_worktree_key = ?
         AND anchor_kind = 'uncommitted'
         AND uncommitted_state = 'active'
       ORDER BY created_at ASC, id ASC`
    )
    .all(ownerWorktreeKey)
    .map(decodeAnchorRow)
}

function batchLoadAnchorRelations(
  db: SyncDatabase,
  anchorIds: readonly string[],
  repoCommonDirKey: string
): {
  remotesByAnchor: Map<string, string[]>
  trackingByAnchor: Map<string, InlineChatAnchorTrackingRecord[]>
  threadsByAnchor: Map<string, InlineChatThreadRecord[]>
} {
  const remotesByAnchor = new Map<string, string[]>()
  const trackingByAnchor = new Map<string, InlineChatAnchorTrackingRecord[]>()
  const threadsByAnchor = new Map<string, InlineChatThreadRecord[]>()
  for (let offset = 0; offset < anchorIds.length; offset += SQL_IN_CHUNK_SIZE) {
    const chunk = anchorIds.slice(offset, offset + SQL_IN_CHUNK_SIZE)
    const inClause = placeholders(chunk.length)

    const remoteRows = db
      .prepare(
        `SELECT CAST(anchor_id AS BLOB) AS anchor_id, typeof(anchor_id) AS anchor_id_type, remote_key
         FROM inline_chat_anchor_remotes
         WHERE anchor_id IN (${inClause})
         ORDER BY remote_key ASC`
      )
      .all(...chunk)
    for (const row of remoteRows) {
      const anchorId = readStrictIdentityColumn(row, 'anchor_id', 'anchor_id_type')
      const remoteKey = String(row.remote_key ?? '')
      if (remoteKey.length > 0) {
        const list = remotesByAnchor.get(anchorId) ?? []
        list.push(remoteKey)
        remotesByAnchor.set(anchorId, list)
      }
    }

    const trackingRows = db
      .prepare(
        `SELECT ${INLINE_CHAT_TRACKING_COLUMNS}
         FROM inline_chat_anchor_tracking
         WHERE repo_common_dir_key = ? AND anchor_id IN (${inClause})
         ORDER BY updated_at DESC, branch_ref ASC`
      )
      .all(repoCommonDirKey, ...chunk)
    for (const row of trackingRows) {
      const record = decodeTrackingRow(row)
      const list = trackingByAnchor.get(record.anchorId) ?? []
      list.push(record)
      trackingByAnchor.set(record.anchorId, list)
    }

    const threadRows = db
      .prepare(
        `SELECT ${INLINE_CHAT_THREAD_COLUMNS}
         FROM inline_chat_threads
         WHERE anchor_id IN (${inClause})
         ORDER BY created_at ASC, id ASC`
      )
      .all(...chunk)
    for (const row of threadRows) {
      const record = decodeThreadRow(row)
      const list = threadsByAnchor.get(record.anchorId) ?? []
      list.push(record)
      threadsByAnchor.set(record.anchorId, list)
    }
  }
  return { remotesByAnchor, trackingByAnchor, threadsByAnchor }
}

export function selectAnchorsForRepoWithDetails(
  db: SyncDatabase,
  repoCommonDirKey: string,
  remoteKeys: readonly string[]
): InlineChatAnchorWithDetails[] {
  const normalized = normalizeRemoteKeys(remoteKeys)
  const scope = buildSymmetricalRepoWhereClause('a', repoCommonDirKey, normalized)
  const anchors = db
    .prepare(
      `SELECT ${INLINE_CHAT_ANCHOR_COLUMNS}
       FROM inline_chat_anchors a
       WHERE ${scope.clause}
       ORDER BY a.created_at ASC, a.id ASC`
    )
    .all(...scope.bindings)
    .map(decodeAnchorRow)
  if (anchors.length === 0) {
    return []
  }
  const { remotesByAnchor, trackingByAnchor, threadsByAnchor } = batchLoadAnchorRelations(
    db,
    anchors.map((anchor) => anchor.id),
    repoCommonDirKey
  )
  return anchors.map((anchor) => ({
    anchor,
    remoteKeys: remotesByAnchor.get(anchor.id) ?? [],
    tracking: trackingByAnchor.get(anchor.id) ?? [],
    threads: threadsByAnchor.get(anchor.id) ?? []
  }))
}

export function selectAnchorWithDetails(
  db: SyncDatabase,
  anchorId: string,
  repoCommonDirKey?: string
): InlineChatAnchorWithDetails | null {
  const anchor = selectAnchorById(db, anchorId)
  if (!anchor) {
    return null
  }
  return {
    anchor,
    remoteKeys: selectRemotesForAnchor(db, anchorId),
    tracking: selectTrackingForAnchor(db, anchorId, repoCommonDirKey ?? anchor.repoCommonDirKey),
    threads: selectThreadsForAnchor(db, anchorId)
  }
}

export function collectMissingRemoteAnchorIds(
  items: readonly InlineChatAnchorWithDetails[],
  repoCommonDirKey: string,
  normalizedRemotes: readonly string[]
): string[] {
  return items
    .filter(
      (item) =>
        item.anchor.anchorKind !== 'folder' &&
        item.anchor.repoCommonDirKey === repoCommonDirKey &&
        normalizedRemotes.some((key) => !item.remoteKeys.includes(key))
    )
    .map((item) => item.anchor.id)
}

export function listAnchorsForRepoWithBackfill(params: {
  db: SyncDatabase
  repoCommonDirKey: string
  remoteKeys: readonly string[]
  isWritable: () => boolean
  backfill: (missingAnchorIds: readonly string[], normalizedRemotes: readonly string[]) => void
}): InlineChatAnchorWithDetails[] {
  const normalizedRemotes = normalizeRemoteKeys(params.remoteKeys)
  const items = selectAnchorsForRepoWithDetails(
    params.db,
    params.repoCommonDirKey,
    normalizedRemotes
  )
  if (!params.isWritable() || normalizedRemotes.length === 0 || items.length === 0) {
    return items
  }
  const missingAnchorIds = collectMissingRemoteAnchorIds(
    items,
    params.repoCommonDirKey,
    normalizedRemotes
  )
  if (missingAnchorIds.length === 0) {
    return items
  }
  params.backfill(missingAnchorIds, normalizedRemotes)
  const backfilled = new Set(missingAnchorIds)
  for (const item of items) {
    if (backfilled.has(item.anchor.id)) {
      item.remoteKeys = normalizeRemoteKeys([...item.remoteKeys, ...normalizedRemotes])
    }
  }
  return items
}
