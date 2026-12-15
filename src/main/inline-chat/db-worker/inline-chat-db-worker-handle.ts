import {
  InlineChatDatabaseReadOnlyError,
  InlineChatDatabaseReplacedError
} from '../inline-chat-database-types'
import type * as DbTypes from '../inline-chat-database-types'
import { markInlineChatSessionLinkageSync } from '../inline-chat-session-deletion'
import type {
  InlineChatDatabaseClient,
  InlineChatDbGenerationFence,
  InlineChatDbMethodOp
} from './inline-chat-db-client-interface'
import {
  InlineChatDbHandleSession,
  type InlineChatDbOpenState,
  type InlineChatDbWorkerCaller,
  type InlineChatDbWorkerCallOptions
} from './inline-chat-db-worker-protocol'

export type { InlineChatDbWorkerCaller, InlineChatDbWorkerCallOptions }

export class InlineChatDatabaseHandle implements InlineChatDatabaseClient {
  private readonly session: InlineChatDbHandleSession

  constructor(
    client: InlineChatDbWorkerCaller,
    readonly dbPath: string,
    workerPathKey: string,
    initialOpenState: InlineChatDbOpenState,
    now: () => number
  ) {
    this.session = new InlineChatDbHandleSession(client, workerPathKey, initialOpenState, now)
  }

  get readOnly(): boolean {
    return this.session.openState.readOnly
  }
  get invalidationSignal(): AbortSignal {
    return this.session.invalidationSignal
  }
  get openGeneration(): string {
    return this.session.openState.openGeneration
  }
  get fileIdentity(): string | null {
    return this.session.openState.fileIdentity
  }
  get fileReplaced(): boolean {
    return this.session.fileReplaced
  }
  isOpen = (): boolean => this.session.isOpen()
  isWorkerRetiring = (): boolean => this.session.client.isRetiring?.() ?? false
  waitForWorkerRetirement = (timeoutMs?: number): Promise<boolean> =>
    this.session.client.waitForRetirement
      ? this.session.client.waitForRetirement(timeoutMs)
      : Promise.resolve(true)
  close = (): Promise<void> => this.session.close()

  async refreshOpenState(fence?: InlineChatDbGenerationFence): Promise<InlineChatDbOpenState> {
    const refreshed = await this.session.callFenced<InlineChatDbOpenState>(
      'refreshOpenState',
      [],
      this.session.now(),
      fence
    )
    this.session.syncOpenState(refreshed)
    if (this.session.fileReplaced) {
      throw new InlineChatDatabaseReplacedError()
    }
    return this.session.openState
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
    if (!this.session.isOpen() || this.session.fileReplaced) {
      return false
    }
    try {
      const ok = await this.invoke<boolean>('checkIntegrity', [], false, fence)
      return (
        ok &&
        this.session.isOpen() &&
        !this.session.fileReplaced &&
        (fence?.expectedOpenGeneration === undefined ||
          this.session.openState.openGeneration === fence.expectedOpenGeneration)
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
    this.invoke('getThreadBySessionId', [sessionId], fence?.requireWritable === true, fence)

  listThreadsForAnchor = (anchorId: string): Promise<DbTypes.InlineChatThreadRecord[]> =>
    this.invoke('listThreadsForAnchor', [anchorId])

  listAllThreadSessionIds = (fence?: InlineChatDbGenerationFence): Promise<string[]> =>
    this.invoke('listAllThreadSessionIds', [], false, fence)

  createAnchorAndThread = async (
    anchorInput: DbTypes.CreateInlineChatAnchorInput,
    threadInput: DbTypes.CreateInlineChatThreadInput
  ): Promise<DbTypes.CreateAnchorAndThreadResult> => {
    const reservation = markInlineChatSessionLinkageSync(threadInput.sessionId)
    try {
      await reservation.ensureNotDeleted()
      return await this.invoke<DbTypes.CreateAnchorAndThreadResult>(
        'createAnchorAndThread',
        [anchorInput, threadInput],
        true
      )
    } finally {
      reservation.release()
    }
  }

  createThreadOnAnchor = async (
    anchorId: string,
    threadInput: DbTypes.CreateInlineChatThreadInput,
    remoteKeys: readonly string[] = []
  ): Promise<DbTypes.CreateThreadOnAnchorResult> => {
    const reservation = markInlineChatSessionLinkageSync(threadInput.sessionId)
    try {
      await reservation.ensureNotDeleted()
      return await this.invoke<DbTypes.CreateThreadOnAnchorResult>(
        'createThreadOnAnchor',
        [anchorId, threadInput, [...remoteKeys]],
        true
      )
    } finally {
      reservation.release()
    }
  }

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
    this.invokeWithTimestamp('markUncommittedAnchorOrphaned', [anchorId], updatedAt, guard)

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
    this.invokeWithTimestamp(
      'touchTrunkTracking',
      [anchorId, repoCommonDirKey, branchRef],
      updatedAt,
      guard
    )

  renameThread = (
    threadId: string,
    title: string,
    updatedAt?: number,
    options?: { onlyIfBlank?: boolean }
  ): Promise<DbTypes.InlineChatThreadRecord | null> =>
    this.invokeWithTimestamp('renameThread', [threadId, title], updatedAt, options)

  updateThreadDeliveredInstructions = (
    threadId: string,
    deliveredInstructionsKey: string | null,
    deliveredInstructionsContext: string | null,
    updatedAt?: number
  ): Promise<boolean> =>
    this.invokeWithTimestamp(
      'updateThreadDeliveredInstructions',
      [threadId, deliveredInstructionsKey, deliveredInstructionsContext],
      updatedAt
    )

  deleteThread = (
    threadId: string,
    expected?: DbTypes.DeleteThreadExpected,
    fence?: InlineChatDbGenerationFence
  ): Promise<DbTypes.DeleteThreadResult> =>
    this.invoke('deleteThread', expected ? [threadId, expected] : [threadId], false, fence)

  deleteThreadBySessionId = (sessionId: string): Promise<DbTypes.DeleteThreadResult> =>
    this.invoke('deleteThreadBySessionId', [sessionId])

  deleteAnchor = (
    anchorId: string,
    expectedThreads?: readonly DbTypes.DeleteAnchorExpectedThread[],
    fence?: InlineChatDbGenerationFence
  ): Promise<DbTypes.DeleteAnchorResult> =>
    this.invoke(
      'deleteAnchor',
      expectedThreads ? [anchorId, [...expectedThreads]] : [anchorId],
      false,
      fence
    )

  private invokeWithTimestamp<T>(
    op: InlineChatDbMethodOp,
    head: unknown[],
    updatedAt: number | undefined,
    tail?: unknown
  ): Promise<T> {
    const args =
      tail !== undefined
        ? [...head, updatedAt ?? this.session.now(), tail]
        : updatedAt === undefined
          ? head
          : [...head, updatedAt]
    return this.invoke<T>(op, args, tail === undefined && updatedAt === undefined)
  }

  private invoke<T>(
    op: InlineChatDbMethodOp,
    args: unknown[],
    passNow = false,
    fence?: InlineChatDbGenerationFence
  ): Promise<T> {
    return this.session.callFenced<T>(op, args, passNow ? this.session.now() : undefined, fence)
  }
}
