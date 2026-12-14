import { randomUUID } from 'node:crypto'
import { normalizeInlineChatRelativePath } from '../../shared/inline-chat/inline-chat-path-validation'
import type SyncDatabase from '../sqlite/sync-database'
import {
  findAnchorByDedupKey,
  findMatchingAnchorAcrossClones,
  insertAnchorRemotes,
  normalizeRemoteKeys,
  placeholders,
  selectAnchorById,
  selectRemotesForAnchor,
  selectThreadById
} from './inline-chat-database-queries'
import { readStrictIdentityColumn } from './inline-chat-database-rows'
import {
  computeInlineChatDedupKey,
  computeOrphanedAnchorDedupKey
} from './inline-chat-database-schema'
import type {
  CreateAnchorAndThreadResult,
  CreateInlineChatAnchorInput,
  CreateInlineChatThreadInput,
  CreateThreadOnAnchorResult,
  InlineChatThreadRecord
} from './inline-chat-database-types'

function insertThreadRow(
  db: SyncDatabase,
  anchorId: string,
  input: CreateInlineChatThreadInput,
  nowMs: number
): InlineChatThreadRecord {
  const threadId = input.id ?? randomUUID()
  const parentThreadId = input.parentThreadId ?? null
  if (parentThreadId !== null) {
    if (parentThreadId === threadId) {
      throw new Error(`Inline chat thread ${threadId} cannot reference itself as parentThreadId`)
    }
    const parentThread = selectThreadById(db, parentThreadId)
    if (!parentThread || parentThread.anchorId !== anchorId) {
      throw new Error(
        `Parent thread ${parentThreadId} does not belong to inline chat anchor ${anchorId}`
      )
    }
  }
  const createdAt = input.createdAt ?? nowMs
  const updatedAt = input.updatedAt ?? createdAt
  db.prepare(
    `INSERT INTO inline_chat_threads (
       id, anchor_id, session_id, parent_thread_id, fork_source_item_id, fork_kind,
       origin_workspace_id, origin_worktree_identity_key, title,
       seed_context_json, delivered_instructions_key, delivered_instructions_context,
       created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    threadId,
    anchorId,
    input.sessionId,
    parentThreadId,
    input.forkSourceItemId ?? null,
    input.forkKind,
    input.originWorkspaceId,
    input.originWorktreeIdentityKey,
    input.title ?? '',
    input.seedContextJson ?? null,
    input.deliveredInstructionsKey ?? null,
    input.deliveredInstructionsContext ?? null,
    createdAt,
    updatedAt
  )
  const inserted = selectThreadById(db, threadId)
  if (!inserted) {
    throw new Error(`Failed to reload inserted inline chat thread ${threadId}`)
  }
  return inserted
}

export function createAnchorAndThreadInTx(
  db: SyncDatabase,
  anchorInput: CreateInlineChatAnchorInput,
  threadInput: CreateInlineChatThreadInput,
  nowMs: number
): CreateAnchorAndThreadResult {
  const anchorFilePath = normalizeInlineChatRelativePath(anchorInput.anchorFilePath)
  const isFolder = anchorInput.anchorKind === 'folder'
  const isCommit = anchorInput.anchorKind === 'commit'
  const isUncommitted = anchorInput.anchorKind === 'uncommitted'
  const effectiveRemotes = isFolder ? [] : normalizeRemoteKeys(anchorInput.remoteKeys)
  const originCommitSha = isCommit ? (anchorInput.originCommitSha ?? null) : null
  const originCommitSubject = isCommit ? (anchorInput.originCommitSubject ?? null) : null
  const originCommitTimestamp = isCommit ? (anchorInput.originCommitTimestamp ?? null) : null
  const baseCommitSha = isUncommitted ? (anchorInput.baseCommitSha ?? null) : null
  const ownerWorktreeKey = isUncommitted ? (anchorInput.ownerWorktreeKey ?? null) : null
  const uncommittedState = isUncommitted ? (anchorInput.uncommittedState ?? 'active') : 'active'
  const uncommittedSource = isUncommitted ? (anchorInput.uncommittedSource ?? 'working-tree') : null
  const selectedVisibleText = anchorInput.selectedVisibleText ?? null
  const visibleTextOccurrence = anchorInput.visibleTextOccurrence ?? null
  const candidateId = anchorInput.id ?? randomUUID()
  const isInsertedOrphaned = isUncommitted && uncommittedState === 'orphaned'

  const dedupKey = isInsertedOrphaned
    ? computeOrphanedAnchorDedupKey(candidateId)
    : computeInlineChatDedupKey({
        repoCommonDirKey: anchorInput.repoCommonDirKey,
        anchorKind: anchorInput.anchorKind,
        originCommitSha,
        baseCommitSha,
        ownerWorktreeKey,
        uncommittedSource,
        anchorFilePath,
        startLine: anchorInput.startLine,
        startCol: anchorInput.startCol,
        endLine: anchorInput.endLine,
        endCol: anchorInput.endCol,
        selectedVisibleText,
        visibleTextOccurrence,
        selectedLinesSha256: anchorInput.selectedLinesSha256
      })

  const existing = isInsertedOrphaned
    ? null
    : (findMatchingAnchorAcrossClones(db, {
        repoCommonDirKey: anchorInput.repoCommonDirKey,
        remoteKeys: effectiveRemotes,
        anchorKind: anchorInput.anchorKind,
        originCommitSha,
        baseCommitSha,
        ownerWorktreeKey,
        uncommittedSource,
        anchorFilePath,
        startLine: anchorInput.startLine,
        startCol: anchorInput.startCol,
        endLine: anchorInput.endLine,
        endCol: anchorInput.endCol,
        selectedVisibleText,
        visibleTextOccurrence,
        selectedLinesSha256: anchorInput.selectedLinesSha256
      }) ?? findAnchorByDedupKey(db, dedupKey))

  let anchorId: string
  let reusedAnchor: boolean
  if (existing) {
    anchorId = existing.id
    reusedAnchor = true
    if (existing.anchorKind !== 'folder') {
      insertAnchorRemotes(db, anchorId, effectiveRemotes)
    }
  } else {
    const createdAt = anchorInput.createdAt ?? nowMs
    const updatedAt = anchorInput.updatedAt ?? createdAt
    const insertResult = db
      .prepare(
        `INSERT INTO inline_chat_anchors (
           id, dedup_key, repo_common_dir_key, anchor_kind, uncommitted_state, uncommitted_source,
           origin_commit_sha, origin_commit_subject, origin_commit_timestamp,
           base_commit_sha, owner_worktree_key, anchor_file_path,
           start_line, start_col, end_line, end_col,
           selected_raw_text, selected_visible_text, visible_text_occurrence,
           md_block_start_line, md_block_end_line,
           selected_lines_sha256, context_before, context_after,
           reanchored_history_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(dedup_key) DO NOTHING`
      )
      .run(
        candidateId,
        dedupKey,
        anchorInput.repoCommonDirKey,
        anchorInput.anchorKind,
        uncommittedState,
        uncommittedSource,
        originCommitSha,
        originCommitSubject,
        originCommitTimestamp,
        baseCommitSha,
        ownerWorktreeKey,
        anchorFilePath,
        anchorInput.startLine,
        anchorInput.startCol,
        anchorInput.endLine,
        anchorInput.endCol,
        anchorInput.selectedRawText,
        selectedVisibleText,
        visibleTextOccurrence,
        anchorInput.mdBlockStartLine ?? null,
        anchorInput.mdBlockEndLine ?? null,
        anchorInput.selectedLinesSha256,
        anchorInput.contextBefore ?? '',
        anchorInput.contextAfter ?? '',
        anchorInput.reanchoredHistoryJson ?? '[]',
        createdAt,
        updatedAt
      )
    if (Number(insertResult.changes) === 0) {
      const winner = findAnchorByDedupKey(db, dedupKey)
      if (!winner) {
        throw new Error(`Failed to resolve deduplicated anchor for dedup_key ${dedupKey}`)
      }
      anchorId = winner.id
      reusedAnchor = true
    } else {
      anchorId = candidateId
      reusedAnchor = false
    }
    if (!isFolder) {
      insertAnchorRemotes(db, anchorId, effectiveRemotes)
    }
  }

  const thread = insertThreadRow(db, anchorId, threadInput, nowMs)
  const anchor = selectAnchorById(db, anchorId)
  if (!anchor) {
    throw new Error(`Failed to reload inline chat anchor ${anchorId}`)
  }
  return {
    anchor,
    remoteKeys: selectRemotesForAnchor(db, anchorId),
    thread,
    reusedAnchor
  }
}

export function createThreadOnAnchorInTx(
  db: SyncDatabase,
  anchorId: string,
  threadInput: CreateInlineChatThreadInput,
  remoteKeys: readonly string[],
  nowMs: number
): CreateThreadOnAnchorResult {
  const anchor = selectAnchorById(db, anchorId)
  if (!anchor) {
    throw new Error(`Inline chat anchor not found: ${anchorId}`)
  }
  if (anchor.anchorKind !== 'folder' && remoteKeys.length > 0) {
    insertAnchorRemotes(db, anchorId, remoteKeys)
  }
  const thread = insertThreadRow(db, anchorId, threadInput, nowMs)
  return {
    anchor,
    remoteKeys: selectRemotesForAnchor(db, anchorId),
    thread
  }
}

export function backfillAnchorRemotesInTx(
  db: SyncDatabase,
  anchorIds: readonly string[],
  remoteKeys: readonly string[]
): number {
  const normalizedRemotes = normalizeRemoteKeys(remoteKeys)
  const uniqueAnchorIds = [...new Set(anchorIds.filter((id) => id.length > 0))]
  if (normalizedRemotes.length === 0 || uniqueAnchorIds.length === 0) {
    return 0
  }
  let inserted = 0
  for (let offset = 0; offset < uniqueAnchorIds.length; offset += 400) {
    const chunk = uniqueAnchorIds.slice(offset, offset + 400)
    const eligibleRows = db
      .prepare(
        `SELECT CAST(id AS BLOB) AS id, typeof(id) AS id_type FROM inline_chat_anchors
         WHERE id IN (${placeholders(chunk.length)}) AND anchor_kind != 'folder'`
      )
      .all(...chunk)
    for (const row of eligibleRows) {
      const anchorId = readStrictIdentityColumn(row, 'id', 'id_type')
      inserted += insertAnchorRemotes(db, anchorId, normalizedRemotes)
    }
  }
  return inserted
}
