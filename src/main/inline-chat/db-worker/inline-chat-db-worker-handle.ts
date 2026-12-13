import type {
  AdvanceUncommittedAnchorBaseInput,
  AnchorMutationResult,
  CreateAnchorAndThreadResult,
  CreateInlineChatAnchorInput,
  CreateInlineChatThreadInput,
  CreateThreadOnAnchorResult,
  DeleteAnchorResult,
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
  InlineChatDatabaseClient,
  InlineChatDbMethodOp
} from './inline-chat-db-client-interface'
import type { InlineChatDbStoreName } from './inline-chat-db-worker-protocol'

export type InlineChatDbWorkerCaller = {
  call: (
    store: InlineChatDbStoreName,
    path: string,
    op: string,
    args: unknown[],
    nowMs?: number,
    options?: { onlyExistingWorker?: boolean }
  ) => Promise<unknown>
}

export class InlineChatDatabaseHandle implements InlineChatDatabaseClient {
  private closed = false

  constructor(
    private readonly client: InlineChatDbWorkerCaller,
    readonly dbPath: string,
    private readonly workerPathKey: string,
    readonly readOnly: boolean,
    private readonly now: () => number
  ) {}

  isOpen(): boolean {
    return !this.closed
  }

  async close(): Promise<void> {
    if (this.closed) {
      return
    }
    this.closed = true
    await this.client.call('inlineChat', this.workerPathKey, 'close', [], undefined, {
      onlyExistingWorker: true
    })
  }

  getDbCreatedAt(): Promise<number | null> {
    return this.invoke<number | null>('getDbCreatedAt', [])
  }

  checkIntegrity(): Promise<boolean> {
    if (this.closed) {
      return Promise.resolve(false)
    }
    return this.invoke<boolean>('checkIntegrity', []).catch(() => false)
  }

  countAnchorsForRepo(repoCommonDirKey: string, remoteKeys: readonly string[]): Promise<number> {
    return this.invoke<number>('countAnchorsForRepo', [repoCommonDirKey, [...remoteKeys]])
  }

  listAnchorsForRepo(
    repoCommonDirKey: string,
    remoteKeys: readonly string[]
  ): Promise<InlineChatAnchorWithDetails[]> {
    return this.invoke<InlineChatAnchorWithDetails[]>('listAnchorsForRepo', [
      repoCommonDirKey,
      [...remoteKeys]
    ])
  }

  backfillAnchorRemotes(
    anchorIds: readonly string[],
    remoteKeys: readonly string[]
  ): Promise<number> {
    return this.invoke<number>('backfillAnchorRemotes', [[...anchorIds], [...remoteKeys]])
  }

  listActiveUncommittedAnchorsForWorktree(
    ownerWorktreeKey: string
  ): Promise<InlineChatAnchorRecord[]> {
    return this.invoke<InlineChatAnchorRecord[]>('listActiveUncommittedAnchorsForWorktree', [
      ownerWorktreeKey
    ])
  }

  listTrunkTrackingForAnchor(
    anchorId: string,
    repoCommonDirKey: string
  ): Promise<InlineChatAnchorTrackingRecord[]> {
    return this.invoke<InlineChatAnchorTrackingRecord[]>('listTrunkTrackingForAnchor', [
      anchorId,
      repoCommonDirKey
    ])
  }

  getAnchorById(anchorId: string): Promise<InlineChatAnchorRecord | null> {
    return this.invoke<InlineChatAnchorRecord | null>('getAnchorById', [anchorId])
  }

  getAnchorRemotes(anchorId: string): Promise<string[]> {
    return this.invoke<string[]>('getAnchorRemotes', [anchorId])
  }

  getAnchorWithDetails(
    anchorId: string,
    repoCommonDirKey?: string
  ): Promise<InlineChatAnchorWithDetails | null> {
    return this.invoke<InlineChatAnchorWithDetails | null>('getAnchorWithDetails', [
      anchorId,
      repoCommonDirKey
    ])
  }

  getThreadById(threadId: string): Promise<InlineChatThreadRecord | null> {
    return this.invoke<InlineChatThreadRecord | null>('getThreadById', [threadId])
  }

  getThreadBySessionId(sessionId: string): Promise<InlineChatThreadRecord | null> {
    return this.invoke<InlineChatThreadRecord | null>('getThreadBySessionId', [sessionId])
  }

  listThreadsForAnchor(anchorId: string): Promise<InlineChatThreadRecord[]> {
    return this.invoke<InlineChatThreadRecord[]>('listThreadsForAnchor', [anchorId])
  }

  listAllThreadSessionIds(): Promise<string[]> {
    return this.invoke<string[]>('listAllThreadSessionIds', [])
  }

  createAnchorAndThread(
    anchorInput: CreateInlineChatAnchorInput,
    threadInput: CreateInlineChatThreadInput
  ): Promise<CreateAnchorAndThreadResult> {
    return this.invoke<CreateAnchorAndThreadResult>(
      'createAnchorAndThread',
      [anchorInput, threadInput],
      true
    )
  }

  createThreadOnAnchor(
    anchorId: string,
    threadInput: CreateInlineChatThreadInput,
    remoteKeys: readonly string[] = []
  ): Promise<CreateThreadOnAnchorResult> {
    return this.invoke<CreateThreadOnAnchorResult>(
      'createThreadOnAnchor',
      [anchorId, threadInput, [...remoteKeys]],
      true
    )
  }

  promoteUncommittedAnchor(
    input: PromoteUncommittedAnchorInput
  ): Promise<AnchorMutationResult | null> {
    return this.invoke<AnchorMutationResult | null>('promoteUncommittedAnchor', [input], true)
  }

  advanceUncommittedAnchorBase(
    input: AdvanceUncommittedAnchorBaseInput
  ): Promise<AnchorMutationResult | null> {
    return this.invoke<AnchorMutationResult | null>('advanceUncommittedAnchorBase', [input], true)
  }

  markUncommittedAnchorOrphaned(
    anchorId: string,
    updatedAt?: number,
    guard?: UncommittedAnchorGuard
  ): Promise<boolean> {
    const args =
      guard !== undefined
        ? [anchorId, updatedAt ?? this.now(), guard]
        : updatedAt === undefined
          ? [anchorId]
          : [anchorId, updatedAt]
    return this.invoke<boolean>(
      'markUncommittedAnchorOrphaned',
      args,
      guard === undefined && updatedAt === undefined
    )
  }

  reanchorAnchor(input: ReanchorAnchorInput): Promise<AnchorMutationResult | null> {
    return this.invoke<AnchorMutationResult | null>('reanchorAnchor', [input], true)
  }

  upsertTrunkTracking(
    input: UpsertTrunkTrackingInput,
    predicates: TrunkTrackingEvictionPredicates
  ): Promise<UpsertTrunkTrackingResult> {
    return this.invoke<UpsertTrunkTrackingResult>('upsertTrunkTracking', [input, predicates], true)
  }

  touchTrunkTracking(
    anchorId: string,
    repoCommonDirKey: string,
    branchRef: string,
    updatedAt?: number,
    guard?: TrunkTrackingAnchorGuard
  ): Promise<boolean> {
    const args =
      guard !== undefined
        ? [anchorId, repoCommonDirKey, branchRef, updatedAt ?? this.now(), guard]
        : updatedAt === undefined
          ? [anchorId, repoCommonDirKey, branchRef]
          : [anchorId, repoCommonDirKey, branchRef, updatedAt]
    return this.invoke<boolean>(
      'touchTrunkTracking',
      args,
      guard === undefined && updatedAt === undefined
    )
  }

  renameThread(
    threadId: string,
    title: string,
    updatedAt?: number,
    options?: { onlyIfBlank?: boolean }
  ): Promise<InlineChatThreadRecord | null> {
    const args =
      options !== undefined
        ? [threadId, title, updatedAt ?? this.now(), options]
        : updatedAt === undefined
          ? [threadId, title]
          : [threadId, title, updatedAt]
    return this.invoke<InlineChatThreadRecord | null>(
      'renameThread',
      args,
      options === undefined && updatedAt === undefined
    )
  }

  updateThreadDeliveredInstructions(
    threadId: string,
    deliveredInstructionsKey: string | null,
    deliveredInstructionsContext: string | null,
    updatedAt?: number
  ): Promise<boolean> {
    const args =
      updatedAt === undefined
        ? [threadId, deliveredInstructionsKey, deliveredInstructionsContext]
        : [threadId, deliveredInstructionsKey, deliveredInstructionsContext, updatedAt]
    return this.invoke<boolean>('updateThreadDeliveredInstructions', args, updatedAt === undefined)
  }

  deleteThread(threadId: string): Promise<DeleteThreadResult> {
    return this.invoke<DeleteThreadResult>('deleteThread', [threadId])
  }

  deleteThreadBySessionId(sessionId: string): Promise<DeleteThreadResult> {
    return this.invoke<DeleteThreadResult>('deleteThreadBySessionId', [sessionId])
  }

  deleteAnchor(anchorId: string): Promise<DeleteAnchorResult> {
    return this.invoke<DeleteAnchorResult>('deleteAnchor', [anchorId])
  }

  private invoke<T>(op: InlineChatDbMethodOp, args: unknown[], passNow = false): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error('InlineChatDatabase is closed'))
    }
    const nowMs = passNow ? this.now() : undefined
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: worker method returns the exact contract type for `op`.
    return this.client.call('inlineChat', this.workerPathKey, op, args, nowMs) as Promise<T>
  }
}
