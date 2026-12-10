import { normalizeInlineChatRelativePath } from '../../shared/inline-chat/inline-chat-path-validation'
import type { InlineChatReanchorHistoryEntry } from '../../shared/inline-chat/inline-chat-types'
import type SyncDatabase from '../sqlite/sync-database'
import {
  findAnchorByDedupKey,
  findMatchingAnchorAcrossClones,
  insertAnchorRemotes,
  normalizeRemoteKeys,
  selectAnchorById,
  selectRemotesForAnchor
} from './inline-chat-database-queries'
import { computeInlineChatDedupKey } from './inline-chat-database-schema'
import type {
  AnchorMutationResult,
  InlineChatAnchorRecord,
  ReanchorAnchorInput
} from './inline-chat-database-types'

export function mergeAnchorIntoTargetInTx(
  db: SyncDatabase,
  sourceAnchor: InlineChatAnchorRecord,
  targetAnchor: InlineChatAnchorRecord,
  remoteKeys: readonly string[],
  extraHistoryEntry: InlineChatReanchorHistoryEntry | null,
  updatedAt: number
): AnchorMutationResult {
  // Reassign threads before deleting sourceAnchor so ON DELETE CASCADE never drops threads or parent_thread_id links.
  db.prepare('UPDATE inline_chat_threads SET anchor_id = ? WHERE anchor_id = ?').run(
    targetAnchor.id,
    sourceAnchor.id
  )
  const mergedHistory: InlineChatReanchorHistoryEntry[] = [
    ...targetAnchor.reanchoredHistory,
    ...sourceAnchor.reanchoredHistory,
    ...(extraHistoryEntry ? [extraHistoryEntry] : [])
  ]
  const nextUpdatedAt = Math.max(targetAnchor.updatedAt, updatedAt)
  db.prepare(
    `UPDATE inline_chat_anchors
     SET reanchored_history_json = ?, updated_at = ?
     WHERE id = ?`
  ).run(JSON.stringify(mergedHistory), nextUpdatedAt, targetAnchor.id)

  if (targetAnchor.anchorKind !== 'folder') {
    insertAnchorRemotes(db, targetAnchor.id, remoteKeys)
  }
  // Deleting the empty shell cascades deletion of sourceAnchor's stale tracking and remote rows.
  db.prepare('DELETE FROM inline_chat_anchors WHERE id = ?').run(sourceAnchor.id)

  const reloaded = selectAnchorById(db, targetAnchor.id)
  if (!reloaded) {
    throw new Error(`Failed to reload merge target anchor ${targetAnchor.id}`)
  }
  return {
    anchor: reloaded,
    remoteKeys: selectRemotesForAnchor(db, targetAnchor.id),
    mergedFromAnchorId: sourceAnchor.id
  }
}

export function reanchorAnchorInTx(
  db: SyncDatabase,
  input: ReanchorAnchorInput,
  nowMs: number
): AnchorMutationResult | null {
  const source = selectAnchorById(db, input.anchorId)
  if (!source) {
    return null
  }
  const updatedAt = input.updatedAt ?? nowMs
  const anchorFilePath = normalizeInlineChatRelativePath(input.anchorFilePath)
  const isFolder = input.anchorKind === 'folder'
  const isCommit = input.anchorKind === 'commit'
  const isUncommitted = input.anchorKind === 'uncommitted'
  const targetRepoCommonDirKey = input.repoCommonDirKey ?? source.repoCommonDirKey
  const originCommitSha = isCommit ? (input.originCommitSha ?? null) : null
  const originCommitSubject = isCommit ? (input.originCommitSubject ?? null) : null
  const originCommitTimestamp = isCommit ? (input.originCommitTimestamp ?? null) : null
  const baseCommitSha = isUncommitted ? (input.baseCommitSha ?? null) : null
  const ownerWorktreeKey = isUncommitted ? (input.ownerWorktreeKey ?? null) : null
  const uncommittedSource = isUncommitted ? (input.uncommittedSource ?? 'working-tree') : null
  const selectedVisibleText = input.selectedVisibleText ?? null
  const visibleTextOccurrence = input.visibleTextOccurrence ?? null

  const historyEntry: InlineChatReanchorHistoryEntry = {
    previousAnchorKind: source.anchorKind,
    previousOriginCommitSha: source.originCommitSha,
    previousBaseCommitSha: source.baseCommitSha,
    previousAnchorFilePath: source.anchorFilePath,
    previousRange: {
      startLine: source.startLine,
      startCol: source.startCol,
      endLine: source.endLine,
      endCol: source.endCol
    },
    reanchoredAt: updatedAt
  }
  const newDedupKey = computeInlineChatDedupKey({
    repoCommonDirKey: targetRepoCommonDirKey,
    anchorKind: input.anchorKind,
    originCommitSha,
    baseCommitSha,
    ownerWorktreeKey,
    uncommittedSource,
    anchorFilePath,
    startLine: input.startLine,
    startCol: input.startCol,
    endLine: input.endLine,
    endCol: input.endCol,
    selectedVisibleText,
    visibleTextOccurrence,
    selectedLinesSha256: input.selectedLinesSha256
  })
  const mergedRemotes = isFolder
    ? []
    : normalizeRemoteKeys([...selectRemotesForAnchor(db, source.id), ...input.remoteKeys])

  const conflict =
    findMatchingAnchorAcrossClones(db, {
      repoCommonDirKey: targetRepoCommonDirKey,
      remoteKeys: mergedRemotes,
      anchorKind: input.anchorKind,
      originCommitSha,
      baseCommitSha,
      ownerWorktreeKey,
      uncommittedSource,
      anchorFilePath,
      startLine: input.startLine,
      startCol: input.startCol,
      endLine: input.endLine,
      endCol: input.endCol,
      selectedVisibleText,
      visibleTextOccurrence,
      selectedLinesSha256: input.selectedLinesSha256,
      excludeAnchorId: source.id
    }) ?? findAnchorByDedupKey(db, newDedupKey, source.id)

  if (conflict) {
    return mergeAnchorIntoTargetInTx(db, source, conflict, mergedRemotes, historyEntry, updatedAt)
  }

  const isNoopSelfReanchor =
    newDedupKey === source.dedupKey &&
    source.uncommittedState === 'active' &&
    input.anchorKind === source.anchorKind &&
    targetRepoCommonDirKey === source.repoCommonDirKey &&
    anchorFilePath === source.anchorFilePath &&
    input.startLine === source.startLine &&
    input.startCol === source.startCol &&
    input.endLine === source.endLine &&
    input.endCol === source.endCol &&
    originCommitSha === source.originCommitSha &&
    baseCommitSha === source.baseCommitSha &&
    ownerWorktreeKey === source.ownerWorktreeKey &&
    uncommittedSource === source.uncommittedSource &&
    selectedVisibleText === source.selectedVisibleText &&
    visibleTextOccurrence === source.visibleTextOccurrence &&
    input.selectedLinesSha256 === source.selectedLinesSha256
  if (isNoopSelfReanchor) {
    if (!isFolder) {
      insertAnchorRemotes(db, source.id, mergedRemotes)
    }
    return {
      anchor: source,
      remoteKeys: selectRemotesForAnchor(db, source.id),
      mergedFromAnchorId: null
    }
  }

  const nextHistory = [...source.reanchoredHistory, historyEntry]
  db.prepare(
    `UPDATE inline_chat_anchors
     SET dedup_key = ?,
         repo_common_dir_key = ?,
         anchor_kind = ?,
         uncommitted_state = 'active',
         uncommitted_source = ?,
         origin_commit_sha = ?,
         origin_commit_subject = ?,
         origin_commit_timestamp = ?,
         base_commit_sha = ?,
         owner_worktree_key = ?,
         anchor_file_path = ?,
         start_line = ?,
         start_col = ?,
         end_line = ?,
         end_col = ?,
         selected_raw_text = ?,
         selected_visible_text = ?,
         visible_text_occurrence = ?,
         md_block_start_line = ?,
         md_block_end_line = ?,
         selected_lines_sha256 = ?,
         context_before = ?,
         context_after = ?,
         reanchored_history_json = ?,
         updated_at = ?
     WHERE id = ?`
  ).run(
    newDedupKey,
    targetRepoCommonDirKey,
    input.anchorKind,
    uncommittedSource,
    originCommitSha,
    originCommitSubject,
    originCommitTimestamp,
    baseCommitSha,
    ownerWorktreeKey,
    anchorFilePath,
    input.startLine,
    input.startCol,
    input.endLine,
    input.endCol,
    input.selectedRawText,
    selectedVisibleText,
    visibleTextOccurrence,
    input.mdBlockStartLine ?? null,
    input.mdBlockEndLine ?? null,
    input.selectedLinesSha256,
    input.contextBefore ?? '',
    input.contextAfter ?? '',
    JSON.stringify(nextHistory),
    updatedAt,
    source.id
  )
  db.prepare('DELETE FROM inline_chat_anchor_tracking WHERE anchor_id = ?').run(source.id)
  if (isFolder) {
    db.prepare('DELETE FROM inline_chat_anchor_remotes WHERE anchor_id = ?').run(source.id)
  } else {
    insertAnchorRemotes(db, source.id, mergedRemotes)
  }

  const reloaded = selectAnchorById(db, source.id)
  if (!reloaded) {
    throw new Error(`Failed to reload reanchored anchor ${source.id}`)
  }
  return {
    anchor: reloaded,
    remoteKeys: selectRemotesForAnchor(db, source.id),
    mergedFromAnchorId: null
  }
}
