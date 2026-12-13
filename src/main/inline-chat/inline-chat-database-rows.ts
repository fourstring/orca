import type {
  InlineChatAnchorKind,
  InlineChatForkKind,
  InlineChatReanchorHistoryEntry,
  InlineChatUncommittedSource,
  InlineChatUncommittedState
} from '../../shared/inline-chat/inline-chat-types'
import type { SqliteRow } from '../sqlite/sqlite-statement'
import type {
  InlineChatAnchorRecord,
  InlineChatAnchorTrackingRecord,
  InlineChatThreadRecord
} from './inline-chat-database-types'

function readText(row: SqliteRow, column: string): string {
  const value = row[column]
  return typeof value === 'string' ? value : String(value ?? '')
}

function readOptionalText(row: SqliteRow, column: string): string | null {
  const value = row[column]
  return typeof value === 'string' ? value : null
}

function readInteger(row: SqliteRow, column: string): number {
  const value = row[column]
  return typeof value === 'number' ? value : typeof value === 'bigint' ? Number(value) : 0
}

function readOptionalInteger(row: SqliteRow, column: string): number | null {
  const value = row[column]
  return typeof value === 'number' ? value : typeof value === 'bigint' ? Number(value) : null
}

function isAnchorKind(value: unknown): value is InlineChatAnchorKind {
  return value === 'commit' || value === 'uncommitted' || value === 'folder'
}

function isUncommittedState(value: unknown): value is InlineChatUncommittedState {
  return value === 'active' || value === 'orphaned'
}

function isUncommittedSource(value: unknown): value is InlineChatUncommittedSource {
  return value === 'working-tree' || value === 'index'
}

function isForkKind(value: unknown): value is InlineChatForkKind {
  return value === 'root' || value === 'native-fork' || value === 'cross-worktree-branch'
}

function isReanchorHistoryEntry(value: unknown): value is InlineChatReanchorHistoryEntry {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  if (
    !('previousRange' in value) ||
    !('previousAnchorKind' in value) ||
    !('previousOriginCommitSha' in value) ||
    !('previousBaseCommitSha' in value) ||
    !('previousAnchorFilePath' in value) ||
    !('reanchoredAt' in value)
  ) {
    return false
  }
  const range = value.previousRange
  if (
    typeof range !== 'object' ||
    range === null ||
    !('startLine' in range) ||
    !('startCol' in range) ||
    !('endLine' in range) ||
    !('endCol' in range)
  ) {
    return false
  }
  return (
    isAnchorKind(value.previousAnchorKind) &&
    (value.previousOriginCommitSha === null || typeof value.previousOriginCommitSha === 'string') &&
    (value.previousBaseCommitSha === null || typeof value.previousBaseCommitSha === 'string') &&
    typeof value.previousAnchorFilePath === 'string' &&
    typeof range.startLine === 'number' &&
    typeof range.startCol === 'number' &&
    typeof range.endLine === 'number' &&
    typeof range.endCol === 'number' &&
    typeof value.reanchoredAt === 'number'
  )
}

export function parseInlineChatReanchorHistory(raw: string): InlineChatReanchorHistoryEntry[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) {
      return []
    }
    return parsed.filter(isReanchorHistoryEntry)
  } catch {
    return []
  }
}

export function decodeAnchorRow(row: SqliteRow): InlineChatAnchorRecord {
  const rawKind = row.anchor_kind
  const rawState = row.uncommitted_state
  const rawSource = row.uncommitted_source
  const reanchoredHistoryJson = readText(row, 'reanchored_history_json')
  return {
    id: readText(row, 'id'),
    dedupKey: readText(row, 'dedup_key'),
    repoCommonDirKey: readText(row, 'repo_common_dir_key'),
    anchorKind: isAnchorKind(rawKind) ? rawKind : 'commit',
    uncommittedState: isUncommittedState(rawState) ? rawState : 'active',
    uncommittedSource: isUncommittedSource(rawSource) ? rawSource : null,
    originCommitSha: readOptionalText(row, 'origin_commit_sha'),
    originCommitSubject: readOptionalText(row, 'origin_commit_subject'),
    originCommitTimestamp: readOptionalInteger(row, 'origin_commit_timestamp'),
    baseCommitSha: readOptionalText(row, 'base_commit_sha'),
    ownerWorktreeKey: readOptionalText(row, 'owner_worktree_key'),
    anchorFilePath: readText(row, 'anchor_file_path'),
    startLine: readInteger(row, 'start_line'),
    startCol: readInteger(row, 'start_col'),
    endLine: readInteger(row, 'end_line'),
    endCol: readInteger(row, 'end_col'),
    selectedRawText: readText(row, 'selected_raw_text'),
    selectedVisibleText: readOptionalText(row, 'selected_visible_text'),
    visibleTextOccurrence: readOptionalInteger(row, 'visible_text_occurrence'),
    mdBlockStartLine: readOptionalInteger(row, 'md_block_start_line'),
    mdBlockEndLine: readOptionalInteger(row, 'md_block_end_line'),
    selectedLinesSha256: readText(row, 'selected_lines_sha256'),
    contextBefore: readText(row, 'context_before'),
    contextAfter: readText(row, 'context_after'),
    reanchoredHistoryJson,
    reanchoredHistory: parseInlineChatReanchorHistory(reanchoredHistoryJson),
    createdAt: readInteger(row, 'created_at'),
    updatedAt: readInteger(row, 'updated_at')
  }
}

export function decodeTrackingRow(row: SqliteRow): InlineChatAnchorTrackingRecord {
  return {
    anchorId: readText(row, 'anchor_id'),
    repoCommonDirKey: readText(row, 'repo_common_dir_key'),
    branchRef: readText(row, 'branch_ref'),
    trackingCommitSha: readText(row, 'tracking_commit_sha'),
    trackingFilePath: readText(row, 'tracking_file_path'),
    trackingStartLine: readInteger(row, 'tracking_start_line'),
    trackingEndLine: readInteger(row, 'tracking_end_line'),
    updatedAt: readInteger(row, 'updated_at')
  }
}

export function decodeThreadRow(row: SqliteRow): InlineChatThreadRecord {
  const rawForkKind = row.fork_kind
  return {
    id: readText(row, 'id'),
    anchorId: readText(row, 'anchor_id'),
    sessionId: readText(row, 'session_id'),
    parentThreadId: readOptionalText(row, 'parent_thread_id'),
    forkSourceItemId: readOptionalText(row, 'fork_source_item_id'),
    forkKind: isForkKind(rawForkKind) ? rawForkKind : 'root',
    originWorkspaceId: readText(row, 'origin_workspace_id'),
    originWorktreeIdentityKey: readText(row, 'origin_worktree_identity_key'),
    title: readText(row, 'title'),
    seedContextJson: readOptionalText(row, 'seed_context_json'),
    deliveredInstructionsKey: readOptionalText(row, 'delivered_instructions_key'),
    deliveredInstructionsContext: readOptionalText(row, 'delivered_instructions_context'),
    createdAt: readInteger(row, 'created_at'),
    updatedAt: readInteger(row, 'updated_at')
  }
}
