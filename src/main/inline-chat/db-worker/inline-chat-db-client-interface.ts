// Main-thread async contract for InlineChatDatabase. Imports only pure types so main-thread
// callers never pull SQLite modules into the Electron main or orcad event-loop graph.
import type {
  AdvanceUncommittedAnchorBaseInput,
  AnchorMutationResult,
  CreateAnchorAndThreadResult,
  CreateInlineChatAnchorInput,
  CreateInlineChatThreadInput,
  CreateThreadOnAnchorResult,
  DeleteAnchorExpectedThread,
  DeleteAnchorResult,
  DeleteThreadExpected,
  DeleteThreadResult,
  InlineChatAnchorRecord,
  InlineChatAnchorTrackingRecord,
  InlineChatAnchorWithDetails,
  InlineChatThreadRecord,
  PromoteUncommittedAnchorInput,
  ReanchorAnchorInput,
  TrunkTrackingAnchorGuard,
  TrunkTrackingEvictionPredicates,
  UncommittedAnchorGuard,
  UpsertTrunkTrackingInput,
  UpsertTrunkTrackingResult
} from '../inline-chat-database-types'
import type {
  InlineChatDbGenerationFence,
  InlineChatDbOpenState
} from './inline-chat-db-worker-protocol'

export type { InlineChatDbGenerationFence }

export const INLINE_CHAT_DB_METHOD_OPS = [
  'getDbCreatedAt',
  'checkIntegrity',
  'countAnchorsForRepo',
  'listAnchorsForRepo',
  'backfillAnchorRemotes',
  'listActiveUncommittedAnchorsForWorktree',
  'listTrunkTrackingForAnchor',
  'listTrunkTrackingForAnchors',
  'getAnchorById',
  'getAnchorRemotes',
  'getAnchorWithDetails',
  'getThreadById',
  'getThreadBySessionId',
  'listThreadsForAnchor',
  'listAllThreadSessionIds',
  'createAnchorAndThread',
  'createThreadOnAnchor',
  'promoteUncommittedAnchor',
  'advanceUncommittedAnchorBase',
  'markUncommittedAnchorOrphaned',
  'reanchorAnchor',
  'upsertTrunkTracking',
  'touchTrunkTracking',
  'renameThread',
  'updateThreadDeliveredInstructions',
  'deleteThread',
  'deleteThreadBySessionId',
  'deleteAnchor'
] as const

export type InlineChatDbMethodOp = (typeof INLINE_CHAT_DB_METHOD_OPS)[number]

export function isInlineChatDbMethodOp(op: string): op is InlineChatDbMethodOp {
  return INLINE_CHAT_DB_METHOD_OPS.some((entry) => entry === op)
}

/** Async worker-backed interface mirroring every InlineChatDatabase operation off the main loop. */
export type InlineChatDatabaseClient = {
  readonly dbPath: string
  readonly readOnly: boolean
  readonly openGeneration: string
  readonly fileIdentity: string | null
  readonly fileReplaced: boolean
  isOpen(): boolean
  close(): Promise<void>
  refreshOpenState(fence?: InlineChatDbGenerationFence): Promise<InlineChatDbOpenState>
  verifyWritable(fence?: InlineChatDbGenerationFence): Promise<InlineChatDbOpenState>
  isWorkerRetiring?: () => boolean
  waitForWorkerRetirement?: (timeoutMs?: number) => Promise<boolean>
  getDbCreatedAt(fence?: InlineChatDbGenerationFence): Promise<number | null>
  checkIntegrity(fence?: InlineChatDbGenerationFence): Promise<boolean>
  countAnchorsForRepo(repoCommonDirKey: string, remoteKeys: readonly string[]): Promise<number>
  listAnchorsForRepo(
    repoCommonDirKey: string,
    remoteKeys: readonly string[]
  ): Promise<InlineChatAnchorWithDetails[]>
  backfillAnchorRemotes(
    anchorIds: readonly string[],
    remoteKeys: readonly string[]
  ): Promise<number>
  listActiveUncommittedAnchorsForWorktree(
    ownerWorktreeKey: string
  ): Promise<InlineChatAnchorRecord[]>
  listTrunkTrackingForAnchor(
    anchorId: string,
    repoCommonDirKey: string
  ): Promise<InlineChatAnchorTrackingRecord[]>
  listTrunkTrackingForAnchors(
    anchorIds: readonly string[],
    repoCommonDirKey: string
  ): Promise<InlineChatAnchorTrackingRecord[]>
  getAnchorById(anchorId: string): Promise<InlineChatAnchorRecord | null>
  getAnchorRemotes(anchorId: string): Promise<string[]>
  getAnchorWithDetails(
    anchorId: string,
    repoCommonDirKey?: string
  ): Promise<InlineChatAnchorWithDetails | null>
  getThreadById(threadId: string): Promise<InlineChatThreadRecord | null>
  getThreadBySessionId(
    sessionId: string,
    fence?: InlineChatDbGenerationFence
  ): Promise<InlineChatThreadRecord | null>
  listThreadsForAnchor(anchorId: string): Promise<InlineChatThreadRecord[]>
  listAllThreadSessionIds(fence?: InlineChatDbGenerationFence): Promise<string[]>
  createAnchorAndThread(
    anchorInput: CreateInlineChatAnchorInput,
    threadInput: CreateInlineChatThreadInput
  ): Promise<CreateAnchorAndThreadResult>
  createThreadOnAnchor(
    anchorId: string,
    threadInput: CreateInlineChatThreadInput,
    remoteKeys?: readonly string[]
  ): Promise<CreateThreadOnAnchorResult>
  promoteUncommittedAnchor(
    input: PromoteUncommittedAnchorInput
  ): Promise<AnchorMutationResult | null>
  advanceUncommittedAnchorBase(
    input: AdvanceUncommittedAnchorBaseInput
  ): Promise<AnchorMutationResult | null>
  markUncommittedAnchorOrphaned(
    anchorId: string,
    updatedAt?: number,
    guard?: UncommittedAnchorGuard
  ): Promise<boolean>
  reanchorAnchor(input: ReanchorAnchorInput): Promise<AnchorMutationResult | null>
  upsertTrunkTracking(
    input: UpsertTrunkTrackingInput,
    predicates: TrunkTrackingEvictionPredicates
  ): Promise<UpsertTrunkTrackingResult>
  touchTrunkTracking(
    anchorId: string,
    repoCommonDirKey: string,
    branchRef: string,
    updatedAt?: number,
    guard?: TrunkTrackingAnchorGuard
  ): Promise<boolean>
  renameThread(
    threadId: string,
    title: string,
    updatedAt?: number,
    options?: { onlyIfBlank?: boolean }
  ): Promise<InlineChatThreadRecord | null>
  updateThreadDeliveredInstructions(
    threadId: string,
    deliveredInstructionsKey: string | null,
    deliveredInstructionsContext: string | null,
    updatedAt?: number
  ): Promise<boolean>
  deleteThread(
    threadId: string,
    expected?: DeleteThreadExpected,
    fence?: InlineChatDbGenerationFence
  ): Promise<DeleteThreadResult>
  deleteThreadBySessionId(sessionId: string): Promise<DeleteThreadResult>
  deleteAnchor(
    anchorId: string,
    expectedThreads?: readonly DeleteAnchorExpectedThread[],
    fence?: InlineChatDbGenerationFence
  ): Promise<DeleteAnchorResult>
}
