import type {
  InlineChatAnchorKind,
  InlineChatForkKind,
  InlineChatReanchorHistoryEntry,
  InlineChatUncommittedSource,
  InlineChatUncommittedState
} from '../../shared/inline-chat/inline-chat-types'

export class InlineChatDatabaseReadOnlyError extends Error {
  constructor(message = 'Inline chat database schema is newer than this build and is read-only') {
    super(message)
    this.name = 'InlineChatDatabaseReadOnlyError'
  }
}

export class InlineChatDatabaseReplacedError extends Error {
  constructor(message = 'Inline chat database file was removed or replaced') {
    super(message)
    this.name = 'InlineChatDatabaseReplacedError'
  }
}

/** Serializable worker-client open options (never carries worker-internal executable hooks). */
export type InlineChatDbWorkerOpenOptions = {
  now?: () => number
  /** When true, refuse to create a missing database file at the physical SQLite open boundary. */
  fileMustExist?: boolean
  /** When provided, verify `schema_meta.db_created_at` matches before running any write PRAGMA or migration. */
  expectedDbCreatedAt?: number | null
}

/** Existing-only worker-client open options. */
export type InlineChatDbWorkerOpenIfExistsOptions = Omit<
  InlineChatDbWorkerOpenOptions,
  'fileMustExist'
> & {
  expectedFileIdentity?: string
}

export type InlineChatDatabaseOpenOptions = InlineChatDbWorkerOpenOptions & {
  /** Optional worker hook invoked after physical SQLite open and before any bootstrap PRAGMA/DDL. */
  beforeBootstrap?: () => void
}

export type InlineChatDedupKeyInput = {
  repoCommonDirKey: string
  anchorKind: InlineChatAnchorKind
  originCommitSha: string | null
  baseCommitSha: string | null
  ownerWorktreeKey: string | null
  anchorFilePath: string
  startLine: number
  startCol: number
  endLine: number
  endCol: number
  selectedVisibleText: string | null
  visibleTextOccurrence: number | null
  uncommittedSource?: InlineChatUncommittedSource | null
  selectedLinesSha256?: string
}

export type InlineChatAnchorRecord = {
  id: string
  dedupKey: string
  repoCommonDirKey: string
  anchorKind: InlineChatAnchorKind
  uncommittedState: InlineChatUncommittedState
  uncommittedSource: InlineChatUncommittedSource | null
  originCommitSha: string | null
  originCommitSubject: string | null
  originCommitTimestamp: number | null
  baseCommitSha: string | null
  ownerWorktreeKey: string | null
  anchorFilePath: string
  startLine: number
  startCol: number
  endLine: number
  endCol: number
  selectedRawText: string
  selectedVisibleText: string | null
  visibleTextOccurrence: number | null
  mdBlockStartLine: number | null
  mdBlockEndLine: number | null
  selectedLinesSha256: string
  contextBefore: string
  contextAfter: string
  reanchoredHistoryJson: string
  reanchoredHistory: InlineChatReanchorHistoryEntry[]
  createdAt: number
  updatedAt: number
}

export type InlineChatAnchorTrackingRecord = {
  anchorId: string
  repoCommonDirKey: string
  branchRef: string
  trackingCommitSha: string
  trackingFilePath: string
  trackingStartLine: number
  trackingEndLine: number
  updatedAt: number
}

export type InlineChatThreadRecord = {
  id: string
  anchorId: string
  sessionId: string
  parentThreadId: string | null
  forkSourceItemId: string | null
  forkKind: InlineChatForkKind
  originWorkspaceId: string
  originWorktreeIdentityKey: string
  title: string
  seedContextJson: string | null
  deliveredInstructionsKey: string | null
  deliveredInstructionsContext: string | null
  createdAt: number
  updatedAt: number
}

export type InlineChatAnchorWithDetails = {
  anchor: InlineChatAnchorRecord
  remoteKeys: string[]
  tracking: InlineChatAnchorTrackingRecord[]
  threads: InlineChatThreadRecord[]
}

export type CreateInlineChatAnchorInput = {
  id?: string
  repoCommonDirKey: string
  remoteKeys: readonly string[]
  anchorKind: InlineChatAnchorKind
  uncommittedState?: InlineChatUncommittedState
  uncommittedSource?: InlineChatUncommittedSource | null
  originCommitSha?: string | null
  originCommitSubject?: string | null
  originCommitTimestamp?: number | null
  baseCommitSha?: string | null
  ownerWorktreeKey?: string | null
  anchorFilePath: string
  startLine: number
  startCol: number
  endLine: number
  endCol: number
  selectedRawText: string
  selectedVisibleText?: string | null
  visibleTextOccurrence?: number | null
  mdBlockStartLine?: number | null
  mdBlockEndLine?: number | null
  selectedLinesSha256: string
  contextBefore?: string
  contextAfter?: string
  reanchoredHistoryJson?: string
  createdAt?: number
  updatedAt?: number
}

export type CreateInlineChatThreadInput = {
  id?: string
  sessionId: string
  parentThreadId?: string | null
  forkSourceItemId?: string | null
  forkKind: InlineChatForkKind
  originWorkspaceId: string
  originWorktreeIdentityKey: string
  title?: string
  seedContextJson?: string | null
  deliveredInstructionsKey?: string | null
  deliveredInstructionsContext?: string | null
  createdAt?: number
  updatedAt?: number
}

export type CreateAnchorAndThreadResult = {
  anchor: InlineChatAnchorRecord
  remoteKeys: string[]
  thread: InlineChatThreadRecord
  reusedAnchor: boolean
}

export type CreateThreadOnAnchorResult = {
  anchor: InlineChatAnchorRecord
  remoteKeys: string[]
  thread: InlineChatThreadRecord
}

export type UncommittedAnchorGuard = {
  expectedBaseCommitSha?: string | null
  expectedDedupKey?: string
}

export type TrunkTrackingAnchorGuard = {
  expectedDedupKey: string
  expectedReanchoredHistoryJson: string
  expectedOriginCommitSha: string | null
  expectedAnchorFilePath: string
  expectedStartLine: number
  expectedEndLine: number
  expectedSameBranchCommitSha: string | null
}

export type PromoteUncommittedAnchorInput = {
  anchorId: string
  originCommitSha: string
  originCommitSubject: string | null
  originCommitTimestamp: number | null
  anchorFilePath: string
  startLine: number
  startCol: number
  endLine: number
  endCol: number
  selectedRawText?: string
  selectedVisibleText?: string | null
  visibleTextOccurrence?: number | null
  mdBlockStartLine?: number | null
  mdBlockEndLine?: number | null
  selectedLinesSha256?: string
  contextBefore?: string
  contextAfter?: string
  remoteKeys: readonly string[]
  expectedBaseCommitSha?: string | null
  expectedDedupKey?: string
  updatedAt?: number
}

export type AdvanceUncommittedAnchorBaseInput = {
  anchorId: string
  newBaseCommitSha: string | null
  anchorFilePath?: string
  startLine?: number
  startCol?: number
  endLine?: number
  endCol?: number
  selectedRawText?: string
  selectedVisibleText?: string | null
  visibleTextOccurrence?: number | null
  mdBlockStartLine?: number | null
  mdBlockEndLine?: number | null
  selectedLinesSha256?: string
  contextBefore?: string
  contextAfter?: string
  remoteKeys?: readonly string[]
  expectedBaseCommitSha?: string | null
  expectedDedupKey?: string
  updatedAt?: number
}

export type ReanchorAnchorInput = {
  anchorId: string
  repoCommonDirKey?: string
  remoteKeys: readonly string[]
  anchorKind: InlineChatAnchorKind
  uncommittedSource?: InlineChatUncommittedSource | null
  originCommitSha?: string | null
  originCommitSubject?: string | null
  originCommitTimestamp?: number | null
  baseCommitSha?: string | null
  ownerWorktreeKey?: string | null
  anchorFilePath: string
  startLine: number
  startCol: number
  endLine: number
  endCol: number
  selectedRawText: string
  selectedVisibleText?: string | null
  visibleTextOccurrence?: number | null
  mdBlockStartLine?: number | null
  mdBlockEndLine?: number | null
  selectedLinesSha256: string
  contextBefore?: string
  contextAfter?: string
  updatedAt?: number
}

export type AnchorMutationResult = {
  anchor: InlineChatAnchorRecord
  remoteKeys: string[]
  mergedFromAnchorId: string | null
}

export type UpsertTrunkTrackingInput = {
  anchorId: string
  repoCommonDirKey: string
  branchRef: string
  trackingCommitSha: string
  trackingFilePath: string
  trackingStartLine: number
  trackingEndLine: number
  guard?: TrunkTrackingAnchorGuard
  updatedAt?: number
}

export type TrunkTrackingEvictionPredicates = {
  /** Tracking commit SHAs confirmed to be ancestors of current HEAD (NEVER evict). */
  headAncestorShas: ReadonlySet<string>
  /** Tracking commit SHAs confirmed to still be reachable from some local/remote branch ref. */
  branchReachableShas: ReadonlySet<string>
  /** branch_ref -> tracking_commit_sha snapshot inspected before BEGIN IMMEDIATE; rows absent here or whose SHA changed concurrently MUST NOT be evicted (TOCTOU fail-safe). */
  evaluatedTrackingShas: ReadonlyMap<string, string>
}

export type UpsertTrunkTrackingResult = {
  upserted: boolean
  tracking: InlineChatAnchorTrackingRecord | null
  evictedBranchRefs: string[]
}

export type DeleteThreadExpected = { anchorId?: string; sessionId?: string }

export type DeleteAnchorExpectedThread = { id: string; sessionId: string }

export type DeleteThreadResult = {
  deleted: boolean
  conflict?: boolean
  anchorId: string | null
  sessionId: string | null
  anchorDeleted: boolean
  anchorFilePath: string | null
  repoCommonDirKey: string | null
  remoteKeys: string[]
}

export type DeleteAnchorResult = {
  deleted: boolean
  anchorFilePath: string | null
  repoCommonDirKey: string | null
  remoteKeys: string[]
  deletedThreadIds: string[]
  deletedSessionIds: string[]
}
