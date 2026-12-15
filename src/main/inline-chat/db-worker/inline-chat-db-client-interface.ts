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

export type InlineChatThreadLookupResult =
  | { kind: 'present'; thread: InlineChatThreadRecord }
  | { kind: 'absent' }
  | { kind: 'unknown'; error: unknown }

const ROLLBACK_RETIREMENT_WAIT_MS = 2_000

/** Best-effort lookup strictly for non-destructive hint cleanup; never use to authorize deletion. */
export async function safeReadInlineChatThreadBySession(
  db: InlineChatDatabaseClient,
  sessionId: string
): Promise<InlineChatThreadRecord | null> {
  try {
    return db.isOpen() ? await db.getThreadBySessionId(sessionId) : null
  } catch {
    return null
  }
}

/**
 * Strict 3-state lookup for rollback decisions: distinguishes present, confirmed absent, and unknown.
 * If the worker is retiring after an ambiguous fault (e.g. lost commit ack), waits boundedly for
 * retirement and re-reads through a healthy worker before deciding.
 */
export async function lookupInlineChatThreadBySessionStrict(
  db: InlineChatDatabaseClient,
  sessionId: string,
  options: { retirementWaitMs?: number } = {}
): Promise<InlineChatThreadLookupResult> {
  if (!db.isOpen() || db.fileReplaced) {
    return {
      kind: 'unknown',
      error: new Error(
        db.fileReplaced ? 'InlineChatDatabase file was replaced' : 'InlineChatDatabase is closed'
      )
    }
  }
  const retirementWaitMs = options.retirementWaitMs ?? ROLLBACK_RETIREMENT_WAIT_MS
  const readOnce = async (): Promise<InlineChatThreadLookupResult> => {
    const thread = await db.getThreadBySessionId(sessionId)
    if (db.fileReplaced) {
      return { kind: 'unknown', error: new Error('InlineChatDatabase file was replaced') }
    }
    return thread ? { kind: 'present', thread } : { kind: 'absent' }
  }
  const waitAndRead = async (fallbackError: unknown): Promise<InlineChatThreadLookupResult> => {
    const retired = (await db.waitForWorkerRetirement?.(retirementWaitMs)) ?? false
    if (!retired || !db.isOpen() || db.fileReplaced) {
      return { kind: 'unknown', error: fallbackError }
    }
    try {
      return await readOnce()
    } catch (error) {
      return { kind: 'unknown', error }
    }
  }
  if (db.isWorkerRetiring?.()) {
    return waitAndRead(
      new Error('InlineChatDatabase worker did not retire within rollback recovery budget')
    )
  }
  try {
    return await readOnce()
  } catch (firstError) {
    return !db.isOpen() || db.fileReplaced || !db.waitForWorkerRetirement
      ? { kind: 'unknown', error: firstError }
      : waitAndRead(firstError)
  }
}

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
  readonly invalidationSignal?: AbortSignal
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
