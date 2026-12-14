import type {
  InlineChatAnchorKind,
  InlineChatForkKind,
  InlineChatReanchorHistoryEntry,
  InlineChatUncommittedSource,
  InlineChatUncommittedState
} from '../../shared/inline-chat/inline-chat-types'
import type SyncDatabase from '../sqlite/sync-database'
import type { SqliteRow } from '../sqlite/sqlite-statement'
import {
  InlineChatDatabaseReplacedError,
  type InlineChatAnchorRecord,
  type InlineChatAnchorTrackingRecord,
  type InlineChatThreadRecord
} from './inline-chat-database-types'

const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export function readStrictIdentityColumn(
  row: SqliteRow,
  column: string,
  typeColumn: string
): string {
  const valueType = row[typeColumn]
  if (valueType !== undefined && valueType !== 'text') {
    throw new Error(`Inline chat database identity column ${column} has invalid type`)
  }
  const raw = row[column]
  if (raw instanceof Uint8Array) {
    if (raw.length === 0 || raw.includes(0)) {
      throw new Error(`Inline chat database identity column ${column} is malformed`)
    }
    try {
      return STRICT_UTF8_DECODER.decode(raw)
    } catch {
      throw new Error(`Inline chat database identity column ${column} contains invalid UTF-8`)
    }
  }
  if (typeof raw === 'string' && raw.length > 0 && !raw.includes('\0')) {
    return raw
  }
  throw new Error(`Inline chat database identity column ${column} is malformed`)
}

function readOptionalStrictIdentityColumn(
  row: SqliteRow,
  column: string,
  typeColumn: string
): string | null {
  const valueType = row[typeColumn]
  if (valueType === 'null' || (valueType === undefined && row[column] === null)) {
    return null
  }
  return readStrictIdentityColumn(row, column, typeColumn)
}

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
    id: readStrictIdentityColumn(row, 'id', 'id_type'),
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
    anchorId: readStrictIdentityColumn(row, 'anchor_id', 'anchor_id_type'),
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
    id: readStrictIdentityColumn(row, 'id', 'id_type'),
    anchorId: readStrictIdentityColumn(row, 'anchor_id', 'anchor_id_type'),
    sessionId: readStrictIdentityColumn(row, 'session_id', 'session_id_type'),
    parentThreadId: readOptionalStrictIdentityColumn(
      row,
      'parent_thread_id',
      'parent_thread_id_type'
    ),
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

export type InlineChatDbCreatedAtReadResult =
  | { readonly kind: 'missing' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'valid'; readonly value: number }

const STRICT_INTEGER_TEXT_PATTERN = /^[1-9][0-9]*$/
const LEGACY_DECIMAL_TEXT_PATTERN = /^([1-9][0-9]*)(?:\.0+)?$/

function hasOnlyAsciiWatermarkBytes(bytes: Uint8Array, allowDot: boolean): boolean {
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i]!
    const isDigit = byte >= 0x30 && byte <= 0x39
    if (!isDigit && !(allowDot && byte === 0x2e)) {
      return false
    }
  }
  return true
}

function parsePositiveSafeIntegerBytes(
  bytes: Uint8Array,
  allowLegacyDecimalSuffix: boolean
): InlineChatDbCreatedAtReadResult {
  if (bytes.length === 0 || !hasOnlyAsciiWatermarkBytes(bytes, allowLegacyDecimalSuffix)) {
    return { kind: 'invalid' }
  }
  let decoded: string
  try {
    decoded = STRICT_UTF8_DECODER.decode(bytes)
  } catch {
    return { kind: 'invalid' }
  }
  const match = (
    allowLegacyDecimalSuffix ? LEGACY_DECIMAL_TEXT_PATTERN : STRICT_INTEGER_TEXT_PATTERN
  ).exec(decoded)
  if (!match) {
    return { kind: 'invalid' }
  }
  const integerDigits = allowLegacyDecimalSuffix ? match[1]! : match[0]
  const parsed = Number(integerDigits)
  return Number.isSafeInteger(parsed) && parsed > 0 && BigInt(integerDigits) === BigInt(parsed)
    ? { kind: 'valid', value: parsed }
    : { kind: 'invalid' }
}

export function readDbCreatedAtResult(db: SyncDatabase): InlineChatDbCreatedAtReadResult {
  if (
    !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta'").get()
  ) {
    return { kind: 'missing' }
  }
  const row = db
    .prepare(
      `SELECT typeof(value) AS valueType,
              CAST(value AS BLOB) AS valueBytes,
              CASE WHEN typeof(value) = 'real' THEN value END AS realValue
       FROM schema_meta
       WHERE key = 'db_created_at'`
    )
    .get()
  if (!row) {
    return { kind: 'missing' }
  }
  if (row.valueType === 'integer' || row.valueType === 'text') {
    return row.valueBytes instanceof Uint8Array
      ? parsePositiveSafeIntegerBytes(row.valueBytes, row.valueType === 'text')
      : { kind: 'invalid' }
  }
  if (row.valueType === 'real') {
    return typeof row.realValue === 'number' &&
      Number.isFinite(row.realValue) &&
      Number.isSafeInteger(row.realValue) &&
      row.realValue > 0
      ? { kind: 'valid', value: row.realValue }
      : { kind: 'invalid' }
  }
  return { kind: 'invalid' }
}

/** Returns the positive safe integer watermark, `null` only when absent, and throws on any invalid value. */
export function readValidDbCreatedAtOrThrow(db: SyncDatabase): number | null {
  const result = readDbCreatedAtResult(db)
  if (result.kind === 'invalid') {
    throw new InlineChatDatabaseReplacedError('Inline chat database logical identity is invalid')
  }
  return result.kind === 'valid' ? result.value : null
}
