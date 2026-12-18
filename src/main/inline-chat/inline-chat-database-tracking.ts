import { normalizeInlineChatRelativePath } from '../../shared/inline-chat/inline-chat-path-validation'
import type SyncDatabase from '../sqlite/sync-database'
import {
  MAX_TRUNK_TRACKING_ROWS_PER_ANCHOR_STORE,
  selectAnchorById,
  selectTrackingForAnchor
} from './inline-chat-database-queries'
import { decodeTrackingRow } from './inline-chat-database-rows'
import { INLINE_CHAT_TRACKING_COLUMNS } from './inline-chat-database-schema'
import type {
  TrunkTrackingAnchorGuard,
  TrunkTrackingEvictionPredicates,
  UpsertTrunkTrackingInput,
  UpsertTrunkTrackingResult
} from './inline-chat-database-types'

function matchesTrunkTrackingGuard(
  db: SyncDatabase,
  anchorId: string,
  repoCommonDirKey: string,
  branchRef: string,
  guard: TrunkTrackingAnchorGuard
): boolean {
  const liveAnchor = selectAnchorById(db, anchorId)
  if (
    !liveAnchor ||
    liveAnchor.anchorKind !== 'commit' ||
    liveAnchor.dedupKey !== guard.expectedDedupKey ||
    liveAnchor.reanchoredHistoryJson !== guard.expectedReanchoredHistoryJson ||
    liveAnchor.originCommitSha !== guard.expectedOriginCommitSha ||
    liveAnchor.anchorFilePath !== guard.expectedAnchorFilePath ||
    liveAnchor.startLine !== guard.expectedStartLine ||
    liveAnchor.endLine !== guard.expectedEndLine
  ) {
    return false
  }
  const liveSameBranch =
    selectTrackingForAnchor(db, anchorId, repoCommonDirKey).find(
      (row) => row.branchRef === branchRef
    ) ?? null
  return (liveSameBranch?.trackingCommitSha ?? null) === guard.expectedSameBranchCommitSha
}

/**
 * Silent keep-alive upsert: writes only to inline_chat_anchor_tracking and never modifies
 * inline_chat_anchors. Eviction uses caller-precomputed Git predicates and refuses to evict
 * HEAD ancestors or rows inserted concurrently after predicate evaluation (TOCTOU fail-safe).
 */
export function upsertTrunkTrackingInTx(
  db: SyncDatabase,
  input: UpsertTrunkTrackingInput,
  predicates: TrunkTrackingEvictionPredicates,
  nowMs: number
): UpsertTrunkTrackingResult {
  if (!input.branchRef.startsWith('refs/heads/') && !input.branchRef.startsWith('refs/remotes/')) {
    return { upserted: false, tracking: null, evictedBranchRefs: [] }
  }

  if (
    input.guard &&
    !matchesTrunkTrackingGuard(
      db,
      input.anchorId,
      input.repoCommonDirKey,
      input.branchRef,
      input.guard
    )
  ) {
    return { upserted: false, tracking: null, evictedBranchRefs: [] }
  }

  const anchorExists = db
    .prepare("SELECT 1 FROM inline_chat_anchors WHERE id = ? AND anchor_kind = 'commit'")
    .get(input.anchorId)
  if (!anchorExists) {
    return { upserted: false, tracking: null, evictedBranchRefs: [] }
  }

  const trackingFilePath = normalizeInlineChatRelativePath(input.trackingFilePath)
  const updatedAt = input.updatedAt ?? nowMs

  db.prepare(
    `INSERT INTO inline_chat_anchor_tracking (
       anchor_id, repo_common_dir_key, branch_ref, tracking_commit_sha,
       tracking_file_path, tracking_start_line, tracking_end_line, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(anchor_id, repo_common_dir_key, branch_ref) DO UPDATE SET
       tracking_commit_sha = excluded.tracking_commit_sha,
       tracking_file_path = excluded.tracking_file_path,
       tracking_start_line = excluded.tracking_start_line,
       tracking_end_line = excluded.tracking_end_line,
       updated_at = excluded.updated_at`
  ).run(
    input.anchorId,
    input.repoCommonDirKey,
    input.branchRef,
    input.trackingCommitSha,
    trackingFilePath,
    input.trackingStartLine,
    input.trackingEndLine,
    updatedAt
  )

  const allRows = selectTrackingForAnchor(db, input.anchorId, input.repoCommonDirKey)
  const evictedBranchRefs: string[] = []
  const excess = allRows.length - MAX_TRUNK_TRACKING_ROWS_PER_ANCHOR_STORE

  if (excess > 0) {
    const evictable = allRows.filter((row) => {
      if (row.branchRef === input.branchRef) {
        return false
      }
      if (predicates.evaluatedTrackingShas.get(row.branchRef) !== row.trackingCommitSha) {
        return false
      }
      if (predicates.headAncestorShas.has(row.trackingCommitSha)) {
        return false
      }
      return true
    })

    evictable.sort((left, right) => {
      const leftReachable = predicates.branchReachableShas.has(left.trackingCommitSha) ? 1 : 0
      const rightReachable = predicates.branchReachableShas.has(right.trackingCommitSha) ? 1 : 0
      if (leftReachable !== rightReachable) {
        return leftReachable - rightReachable
      }
      if (left.updatedAt !== right.updatedAt) {
        return left.updatedAt - right.updatedAt
      }
      return left.branchRef < right.branchRef ? -1 : left.branchRef > right.branchRef ? 1 : 0
    })

    const deleteStmt = db.prepare(
      `DELETE FROM inline_chat_anchor_tracking
       WHERE anchor_id = ? AND repo_common_dir_key = ? AND branch_ref = ?`
    )
    for (const candidate of evictable.slice(0, excess)) {
      deleteStmt.run(candidate.anchorId, candidate.repoCommonDirKey, candidate.branchRef)
      evictedBranchRefs.push(candidate.branchRef)
    }
  }

  const row = db
    .prepare(
      `SELECT ${INLINE_CHAT_TRACKING_COLUMNS}
       FROM inline_chat_anchor_tracking
       WHERE anchor_id = ? AND repo_common_dir_key = ? AND branch_ref = ?`
    )
    .get(input.anchorId, input.repoCommonDirKey, input.branchRef)

  return {
    upserted: true,
    tracking: row ? decodeTrackingRow(row) : null,
    evictedBranchRefs
  }
}

export function touchTrunkTrackingInTx(
  db: SyncDatabase,
  anchorId: string,
  repoCommonDirKey: string,
  branchRef: string,
  updatedAt: number,
  guard?: TrunkTrackingAnchorGuard
): boolean {
  if (guard && !matchesTrunkTrackingGuard(db, anchorId, repoCommonDirKey, branchRef, guard)) {
    return false
  }
  const result = db
    .prepare(
      `UPDATE inline_chat_anchor_tracking
       SET updated_at = ?
       WHERE anchor_id = ? AND repo_common_dir_key = ? AND branch_ref = ?`
    )
    .run(updatedAt, anchorId, repoCommonDirKey, branchRef)
  return Number(result.changes) > 0
}
