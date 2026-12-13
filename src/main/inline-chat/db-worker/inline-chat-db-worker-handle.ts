import {
  InlineChatDatabaseReadOnlyError,
  InlineChatDatabaseReplacedError
} from '../inline-chat-database-types'
import type * as DbTypes from '../inline-chat-database-types'
import type {
  InlineChatDatabaseClient,
  InlineChatDbGenerationFence,
  InlineChatDbMethodOp
} from './inline-chat-db-client-interface'
import type {
  InlineChatDbOpenState,
  InlineChatDbWorkerCaller,
  InlineChatDbWorkerCallOptions
} from './inline-chat-db-worker-protocol'

export type { InlineChatDbWorkerCaller, InlineChatDbWorkerCallOptions }

export class InlineChatDatabaseHandle implements InlineChatDatabaseClient {
  private closed = false
  private _openState: InlineChatDbOpenState
  private readonly initialFileIdentity: string | null
  private readonly initialDbCreatedAt: number | null
  private _fileReplaced = false

  constructor(
    private readonly client: InlineChatDbWorkerCaller,
    readonly dbPath: string,
    private readonly workerPathKey: string,
    initialOpenState: InlineChatDbOpenState,
    private readonly now: () => number
  ) {
    this._openState = initialOpenState
    this.initialFileIdentity = initialOpenState.fileIdentity
    this.initialDbCreatedAt = initialOpenState.dbCreatedAt
  }

  get readOnly(): boolean {
    return this._openState.readOnly
  }
  get openGeneration(): string {
    return this._openState.openGeneration
  }
  get fileIdentity(): string | null {
    return this._openState.fileIdentity
  }
  get fileReplaced(): boolean {
    return this._fileReplaced
  }
  isOpen = (): boolean => !this.closed
  isWorkerRetiring = (): boolean => this.client.isRetiring?.() ?? false
  waitForWorkerRetirement = (timeoutMs?: number): Promise<boolean> =>
    this.client.waitForRetirement ? this.client.waitForRetirement(timeoutMs) : Promise.resolve(true)

  async close(): Promise<void> {
    if (this.closed) {
      return
    }
    this.closed = true
    await this.client.call('inlineChat', this.workerPathKey, 'close', [], undefined, {
      onlyExistingWorker: true
    })
  }

  async refreshOpenState(fence?: InlineChatDbGenerationFence): Promise<InlineChatDbOpenState> {
    if (this.closed) {
      throw new Error('InlineChatDatabase is closed')
    }
    if (this._fileReplaced) {
      throw new InlineChatDatabaseReplacedError()
    }
    const refreshed = await this.client.call(
      'inlineChat',
      this.workerPathKey,
      'refreshOpenState',
      [],
      this.now(),
      this.buildCallOptions(fence)
    )
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: worker `inlineChat.refreshOpenState` returns InlineChatDbOpenState.
    this.syncOpenState(refreshed as InlineChatDbOpenState)
    if (this._fileReplaced) {
      throw new InlineChatDatabaseReplacedError()
    }
    return this._openState
  }

  async verifyWritable(fence?: InlineChatDbGenerationFence): Promise<InlineChatDbOpenState> {
    const state = await this.refreshOpenState(fence)
    if (state.readOnly) {
      throw new InlineChatDatabaseReadOnlyError()
    }
    return state
  }

  getDbCreatedAt = (fence?: InlineChatDbGenerationFence): Promise<number | null> =>
    this.invoke<number | null>('getDbCreatedAt', [], false, fence)

  async checkIntegrity(fence?: InlineChatDbGenerationFence): Promise<boolean> {
    if (this.closed || this._fileReplaced) {
      return false
    }
    try {
      const ok = await this.invoke<boolean>('checkIntegrity', [], false, fence)
      return (
        ok &&
        !this.closed &&
        !this._fileReplaced &&
        (fence?.expectedOpenGeneration === undefined ||
          this._openState.openGeneration === fence.expectedOpenGeneration)
      )
    } catch {
      return false
    }
  }

  countAnchorsForRepo = (
    repoCommonDirKey: string,
    remoteKeys: readonly string[]
  ): Promise<number> =>
    this.invoke<number>('countAnchorsForRepo', [repoCommonDirKey, [...remoteKeys]])

  listAnchorsForRepo = (
    repoCommonDirKey: string,
    remoteKeys: readonly string[]
  ): Promise<DbTypes.InlineChatAnchorWithDetails[]> =>
    this.invoke('listAnchorsForRepo', [repoCommonDirKey, [...remoteKeys]])

  backfillAnchorRemotes = (
    anchorIds: readonly string[],
    remoteKeys: readonly string[]
  ): Promise<number> => this.invoke('backfillAnchorRemotes', [[...anchorIds], [...remoteKeys]])

  listActiveUncommittedAnchorsForWorktree = (
    ownerWorktreeKey: string
  ): Promise<DbTypes.InlineChatAnchorRecord[]> =>
    this.invoke('listActiveUncommittedAnchorsForWorktree', [ownerWorktreeKey])

  listTrunkTrackingForAnchor = (
    anchorId: string,
    repoCommonDirKey: string
  ): Promise<DbTypes.InlineChatAnchorTrackingRecord[]> =>
    this.invoke('listTrunkTrackingForAnchor', [anchorId, repoCommonDirKey])

  listTrunkTrackingForAnchors = (
    anchorIds: readonly string[],
    repoCommonDirKey: string
  ): Promise<DbTypes.InlineChatAnchorTrackingRecord[]> =>
    this.invoke('listTrunkTrackingForAnchors', [[...anchorIds], repoCommonDirKey])

  getAnchorById = (anchorId: string): Promise<DbTypes.InlineChatAnchorRecord | null> =>
    this.invoke('getAnchorById', [anchorId])

  getAnchorRemotes = (anchorId: string): Promise<string[]> =>
    this.invoke('getAnchorRemotes', [anchorId])

  getAnchorWithDetails = (
    anchorId: string,
    repoCommonDirKey?: string
  ): Promise<DbTypes.InlineChatAnchorWithDetails | null> =>
    this.invoke('getAnchorWithDetails', [anchorId, repoCommonDirKey])

  getThreadById = (threadId: string): Promise<DbTypes.InlineChatThreadRecord | null> =>
    this.invoke('getThreadById', [threadId])

  getThreadBySessionId = (
    sessionId: string,
    fence?: InlineChatDbGenerationFence
  ): Promise<DbTypes.InlineChatThreadRecord | null> =>
    this.invoke('getThreadBySessionId', [sessionId], false, fence)

  listThreadsForAnchor = (anchorId: string): Promise<DbTypes.InlineChatThreadRecord[]> =>
    this.invoke('listThreadsForAnchor', [anchorId])

  listAllThreadSessionIds = (fence?: InlineChatDbGenerationFence): Promise<string[]> =>
    this.invoke('listAllThreadSessionIds', [], false, fence)

  createAnchorAndThread = (
    anchorInput: DbTypes.CreateInlineChatAnchorInput,
    threadInput: DbTypes.CreateInlineChatThreadInput
  ): Promise<DbTypes.CreateAnchorAndThreadResult> =>
    this.invoke('createAnchorAndThread', [anchorInput, threadInput], true)

  createThreadOnAnchor = (
    anchorId: string,
    threadInput: DbTypes.CreateInlineChatThreadInput,
    remoteKeys: readonly string[] = []
  ): Promise<DbTypes.CreateThreadOnAnchorResult> =>
    this.invoke('createThreadOnAnchor', [anchorId, threadInput, [...remoteKeys]], true)

  promoteUncommittedAnchor = (
    input: DbTypes.PromoteUncommittedAnchorInput
  ): Promise<DbTypes.AnchorMutationResult | null> =>
    this.invoke('promoteUncommittedAnchor', [input], true)

  advanceUncommittedAnchorBase = (
    input: DbTypes.AdvanceUncommittedAnchorBaseInput
  ): Promise<DbTypes.AnchorMutationResult | null> =>
    this.invoke('advanceUncommittedAnchorBase', [input], true)

  markUncommittedAnchorOrphaned = (
    anchorId: string,
    updatedAt?: number,
    guard?: DbTypes.UncommittedAnchorGuard
  ): Promise<boolean> =>
    this.invoke(
      'markUncommittedAnchorOrphaned',
      guard !== undefined
        ? [anchorId, updatedAt ?? this.now(), guard]
        : updatedAt === undefined
          ? [anchorId]
          : [anchorId, updatedAt],
      guard === undefined && updatedAt === undefined
    )

  reanchorAnchor = (
    input: DbTypes.ReanchorAnchorInput
  ): Promise<DbTypes.AnchorMutationResult | null> => this.invoke('reanchorAnchor', [input], true)

  upsertTrunkTracking = (
    input: DbTypes.UpsertTrunkTrackingInput,
    predicates: DbTypes.TrunkTrackingEvictionPredicates
  ): Promise<DbTypes.UpsertTrunkTrackingResult> =>
    this.invoke('upsertTrunkTracking', [input, predicates], true)

  touchTrunkTracking = (
    anchorId: string,
    repoCommonDirKey: string,
    branchRef: string,
    updatedAt?: number,
    guard?: DbTypes.TrunkTrackingAnchorGuard
  ): Promise<boolean> =>
    this.invoke(
      'touchTrunkTracking',
      guard !== undefined
        ? [anchorId, repoCommonDirKey, branchRef, updatedAt ?? this.now(), guard]
        : updatedAt === undefined
          ? [anchorId, repoCommonDirKey, branchRef]
          : [anchorId, repoCommonDirKey, branchRef, updatedAt],
      guard === undefined && updatedAt === undefined
    )

  renameThread = (
    threadId: string,
    title: string,
    updatedAt?: number,
    options?: { onlyIfBlank?: boolean }
  ): Promise<DbTypes.InlineChatThreadRecord | null> =>
    this.invoke(
      'renameThread',
      options !== undefined
        ? [threadId, title, updatedAt ?? this.now(), options]
        : updatedAt === undefined
          ? [threadId, title]
          : [threadId, title, updatedAt],
      options === undefined && updatedAt === undefined
    )

  updateThreadDeliveredInstructions = (
    threadId: string,
    deliveredInstructionsKey: string | null,
    deliveredInstructionsContext: string | null,
    updatedAt?: number
  ): Promise<boolean> =>
    this.invoke(
      'updateThreadDeliveredInstructions',
      updatedAt === undefined
        ? [threadId, deliveredInstructionsKey, deliveredInstructionsContext]
        : [threadId, deliveredInstructionsKey, deliveredInstructionsContext, updatedAt],
      updatedAt === undefined
    )

  deleteThread = (threadId: string): Promise<DbTypes.DeleteThreadResult> =>
    this.invoke('deleteThread', [threadId])

  deleteThreadBySessionId = (sessionId: string): Promise<DbTypes.DeleteThreadResult> =>
    this.invoke('deleteThreadBySessionId', [sessionId])

  deleteAnchor = (anchorId: string): Promise<DbTypes.DeleteAnchorResult> =>
    this.invoke('deleteAnchor', [anchorId])

  private buildCallOptions(fence?: InlineChatDbGenerationFence): InlineChatDbWorkerCallOptions {
    return {
      expectedFileIdentity: this.initialFileIdentity,
      ...(fence?.expectedOpenGeneration !== undefined
        ? { expectedOpenGeneration: fence.expectedOpenGeneration }
        : {}),
      onOpenState: (openState) => this.syncOpenState(openState)
    }
  }

  private syncOpenState(next: InlineChatDbOpenState): void {
    if (
      (this.initialFileIdentity !== null && next.fileIdentity !== this.initialFileIdentity) ||
      (this.initialDbCreatedAt !== null &&
        next.dbCreatedAt !== null &&
        next.dbCreatedAt !== this.initialDbCreatedAt)
    ) {
      this._fileReplaced = true
    }
    this._openState = next
  }

  private invoke<T>(
    op: InlineChatDbMethodOp,
    args: unknown[],
    passNow = false,
    fence?: InlineChatDbGenerationFence
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error('InlineChatDatabase is closed'))
    }
    if (this._fileReplaced) {
      return Promise.reject(new InlineChatDatabaseReplacedError())
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: worker method returns the exact contract type for `op`.
    return this.client.call(
      'inlineChat',
      this.workerPathKey,
      op,
      args,
      passNow ? this.now() : undefined,
      this.buildCallOptions(fence)
    ) as Promise<T>
  }
}
