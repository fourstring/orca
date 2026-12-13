import { normalizeInlineChatRelativePath } from '../../shared/inline-chat/inline-chat-path-validation'
import type SyncDatabase from '../sqlite/sync-database'
import {
  findAnchorByDedupKey,
  findMatchingAnchorAcrossClones,
  insertAnchorRemotes,
  normalizeRemoteKeys,
  selectAnchorById,
  selectRemotesForAnchor
} from './inline-chat-database-queries'
import { mergeAnchorIntoTargetInTx } from './inline-chat-database-reanchor'
import {
  computeInlineChatDedupKey,
  computeOrphanedAnchorDedupKey
} from './inline-chat-database-schema'
import type {
  AdvanceUncommittedAnchorBaseInput,
  AnchorMutationResult,
  InlineChatAnchorRecord,
  PromoteUncommittedAnchorInput,
  UncommittedAnchorGuard
} from './inline-chat-database-types'

function matchesUncommittedGuard(
  source: InlineChatAnchorRecord | null,
  guard?: UncommittedAnchorGuard
): source is InlineChatAnchorRecord {
  if (!source || source.anchorKind !== 'uncommitted' || source.uncommittedState !== 'active') {
    return false
  }
  if (
    guard?.expectedBaseCommitSha !== undefined &&
    source.baseCommitSha !== guard.expectedBaseCommitSha
  ) {
    return false
  }
  if (guard?.expectedDedupKey !== undefined && source.dedupKey !== guard.expectedDedupKey) {
    return false
  }
  return true
}

export function promoteUncommittedAnchorInTx(
  db: SyncDatabase,
  input: PromoteUncommittedAnchorInput,
  nowMs: number
): AnchorMutationResult | null {
  const source = selectAnchorById(db, input.anchorId)
  if (!matchesUncommittedGuard(source, input)) {
    return null
  }
  const updatedAt = input.updatedAt ?? nowMs
  const anchorFilePath = normalizeInlineChatRelativePath(input.anchorFilePath)
  const selectedVisibleText =
    input.selectedVisibleText !== undefined ? input.selectedVisibleText : source.selectedVisibleText
  const visibleTextOccurrence =
    input.visibleTextOccurrence !== undefined
      ? input.visibleTextOccurrence
      : source.visibleTextOccurrence
  const selectedLinesSha256 = input.selectedLinesSha256 ?? source.selectedLinesSha256
  const newDedupKey = computeInlineChatDedupKey({
    repoCommonDirKey: source.repoCommonDirKey,
    anchorKind: 'commit',
    originCommitSha: input.originCommitSha,
    baseCommitSha: null,
    ownerWorktreeKey: null,
    anchorFilePath,
    startLine: input.startLine,
    startCol: input.startCol,
    endLine: input.endLine,
    endCol: input.endCol,
    selectedVisibleText,
    visibleTextOccurrence
  })
  const mergedRemotes = normalizeRemoteKeys([
    ...selectRemotesForAnchor(db, source.id),
    ...input.remoteKeys
  ])

  const conflict =
    findMatchingAnchorAcrossClones(db, {
      repoCommonDirKey: source.repoCommonDirKey,
      remoteKeys: mergedRemotes,
      anchorKind: 'commit',
      originCommitSha: input.originCommitSha,
      baseCommitSha: null,
      ownerWorktreeKey: null,
      uncommittedSource: null,
      anchorFilePath,
      startLine: input.startLine,
      startCol: input.startCol,
      endLine: input.endLine,
      endCol: input.endCol,
      selectedVisibleText,
      visibleTextOccurrence,
      selectedLinesSha256,
      excludeAnchorId: source.id
    }) ?? findAnchorByDedupKey(db, newDedupKey, source.id)

  if (conflict) {
    return mergeAnchorIntoTargetInTx(db, source, conflict, mergedRemotes, null, updatedAt)
  }

  db.prepare(
    `UPDATE inline_chat_anchors
     SET dedup_key = ?,
         anchor_kind = 'commit',
         uncommitted_state = 'active',
         uncommitted_source = NULL,
         origin_commit_sha = ?,
         origin_commit_subject = ?,
         origin_commit_timestamp = ?,
         base_commit_sha = NULL,
         owner_worktree_key = NULL,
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
         updated_at = ?
     WHERE id = ?`
  ).run(
    newDedupKey,
    input.originCommitSha,
    input.originCommitSubject,
    input.originCommitTimestamp,
    anchorFilePath,
    input.startLine,
    input.startCol,
    input.endLine,
    input.endCol,
    input.selectedRawText ?? source.selectedRawText,
    selectedVisibleText,
    visibleTextOccurrence,
    input.mdBlockStartLine !== undefined ? input.mdBlockStartLine : source.mdBlockStartLine,
    input.mdBlockEndLine !== undefined ? input.mdBlockEndLine : source.mdBlockEndLine,
    input.selectedLinesSha256 ?? source.selectedLinesSha256,
    input.contextBefore ?? source.contextBefore,
    input.contextAfter ?? source.contextAfter,
    updatedAt,
    source.id
  )
  insertAnchorRemotes(db, source.id, mergedRemotes)

  const reloaded = selectAnchorById(db, source.id)
  if (!reloaded) {
    throw new Error(`Failed to reload promoted anchor ${source.id}`)
  }
  return {
    anchor: reloaded,
    remoteKeys: selectRemotesForAnchor(db, source.id),
    mergedFromAnchorId: null
  }
}

export function advanceUncommittedAnchorBaseInTx(
  db: SyncDatabase,
  input: AdvanceUncommittedAnchorBaseInput,
  nowMs: number
): AnchorMutationResult | null {
  const source = selectAnchorById(db, input.anchorId)
  if (!matchesUncommittedGuard(source, input)) {
    return null
  }
  const updatedAt = input.updatedAt ?? nowMs
  const anchorFilePath = normalizeInlineChatRelativePath(
    input.anchorFilePath ?? source.anchorFilePath
  )
  const startLine = input.startLine ?? source.startLine
  const startCol = input.startCol ?? source.startCol
  const endLine = input.endLine ?? source.endLine
  const endCol = input.endCol ?? source.endCol
  const selectedVisibleText =
    input.selectedVisibleText !== undefined ? input.selectedVisibleText : source.selectedVisibleText
  const visibleTextOccurrence =
    input.visibleTextOccurrence !== undefined
      ? input.visibleTextOccurrence
      : source.visibleTextOccurrence
  const selectedLinesSha256 = input.selectedLinesSha256 ?? source.selectedLinesSha256
  const newDedupKey = computeInlineChatDedupKey({
    repoCommonDirKey: source.repoCommonDirKey,
    anchorKind: 'uncommitted',
    originCommitSha: null,
    baseCommitSha: input.newBaseCommitSha,
    ownerWorktreeKey: source.ownerWorktreeKey,
    uncommittedSource: source.uncommittedSource,
    anchorFilePath,
    startLine,
    startCol,
    endLine,
    endCol,
    selectedVisibleText,
    visibleTextOccurrence,
    selectedLinesSha256
  })
  const mergedRemotes = normalizeRemoteKeys([
    ...selectRemotesForAnchor(db, source.id),
    ...(input.remoteKeys ?? [])
  ])

  const conflict =
    findMatchingAnchorAcrossClones(db, {
      repoCommonDirKey: source.repoCommonDirKey,
      remoteKeys: mergedRemotes,
      anchorKind: 'uncommitted',
      originCommitSha: null,
      baseCommitSha: input.newBaseCommitSha,
      ownerWorktreeKey: source.ownerWorktreeKey,
      uncommittedSource: source.uncommittedSource,
      anchorFilePath,
      startLine,
      startCol,
      endLine,
      endCol,
      selectedVisibleText,
      visibleTextOccurrence,
      selectedLinesSha256,
      excludeAnchorId: source.id
    }) ?? findAnchorByDedupKey(db, newDedupKey, source.id)

  if (conflict) {
    return mergeAnchorIntoTargetInTx(db, source, conflict, mergedRemotes, null, updatedAt)
  }

  db.prepare(
    `UPDATE inline_chat_anchors
     SET dedup_key = ?,
         base_commit_sha = ?,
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
         updated_at = ?
     WHERE id = ?`
  ).run(
    newDedupKey,
    input.newBaseCommitSha,
    anchorFilePath,
    startLine,
    startCol,
    endLine,
    endCol,
    input.selectedRawText ?? source.selectedRawText,
    selectedVisibleText,
    visibleTextOccurrence,
    input.mdBlockStartLine !== undefined ? input.mdBlockStartLine : source.mdBlockStartLine,
    input.mdBlockEndLine !== undefined ? input.mdBlockEndLine : source.mdBlockEndLine,
    input.selectedLinesSha256 ?? source.selectedLinesSha256,
    input.contextBefore ?? source.contextBefore,
    input.contextAfter ?? source.contextAfter,
    updatedAt,
    source.id
  )
  insertAnchorRemotes(db, source.id, mergedRemotes)

  const reloaded = selectAnchorById(db, source.id)
  if (!reloaded) {
    throw new Error(`Failed to reload advanced uncommitted anchor ${source.id}`)
  }
  return {
    anchor: reloaded,
    remoteKeys: selectRemotesForAnchor(db, source.id),
    mergedFromAnchorId: null
  }
}

export function markUncommittedAnchorOrphanedInTx(
  db: SyncDatabase,
  anchorId: string,
  updatedAt: number,
  guard?: UncommittedAnchorGuard
): boolean {
  if (guard && !matchesUncommittedGuard(selectAnchorById(db, anchorId), guard)) {
    return false
  }
  const result = db
    .prepare(
      `UPDATE inline_chat_anchors
       SET uncommitted_state = 'orphaned',
           dedup_key = ?,
           updated_at = ?
       WHERE id = ? AND anchor_kind = 'uncommitted' AND uncommitted_state = 'active'`
    )
    .run(computeOrphanedAnchorDedupKey(anchorId), updatedAt, anchorId)
  return Number(result.changes) > 0
}
