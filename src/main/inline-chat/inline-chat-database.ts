import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { SqliteSchemaAccess } from '../sqlite/sqlite-schema-write-floor'
import SyncDatabase from '../sqlite/sync-database'
import * as mutations from './inline-chat-database-mutations'
import {
  readThreadBySessionIdWritableInSnapshot,
  runInlineChatWriteTransaction
} from './inline-chat-database-mutations'
import * as promotion from './inline-chat-database-promotion'
import * as queries from './inline-chat-database-queries'
import { reanchorAnchorInTx } from './inline-chat-database-reanchor'
import * as repoQueries from './inline-chat-database-repo-queries'
import {
  bootstrapInlineChatDatabase,
  checkInlineChatDatabaseIntegrity,
  readDbCreatedAt,
  refreshInlineChatDatabaseSchemaAccess,
  type InlineChatDatabaseOpenSnapshot
} from './inline-chat-database-schema'
import { touchTrunkTrackingInTx, upsertTrunkTrackingInTx } from './inline-chat-database-tracking'
import {
  InlineChatDatabaseReadOnlyError,
  InlineChatDatabaseReplacedError
} from './inline-chat-database-types'
import type * as DbTypes from './inline-chat-database-types'
import * as writes from './inline-chat-database-writes'

export { isSqliteAvailable } from '../sqlite/sqlite-availability'
export { parseInlineChatReanchorHistory } from './inline-chat-database-rows'
export {
  computeInlineChatDedupKey,
  computeOrphanedAnchorDedupKey,
  MAX_TRUNK_TRACKING_ROWS_PER_ANCHOR_STORE
} from './inline-chat-database-queries'
export { INLINE_CHAT_MIGRATIONS } from './inline-chat-database-schema'
export { InlineChatDatabaseReadOnlyError }
export type * from './inline-chat-database-types'

export class InlineChatDatabase {
  private closed = false
  private requestExpectedDbCreatedAt: number | null | undefined

  private constructor(
    private readonly db: SyncDatabase,
    readonly dbPath: string,
    private readonly openState: InlineChatDatabaseOpenSnapshot,
    private readonly now: () => number
  ) {}

  get schemaAccess(): SqliteSchemaAccess {
    return this.openState.schemaAccess
  }

  get readOnly(): boolean {
    return this.openState.schemaAccess === 'read-only'
  }

  static open(
    dbPath: string,
    options: DbTypes.InlineChatDatabaseOpenOptions = {}
  ): InlineChatDatabase {
    const now = options.now ?? Date.now
    if (dbPath !== ':memory:' && !options.fileMustExist) {
      mkdirSync(dirname(dbPath), { recursive: true })
    }
    const db = new SyncDatabase(dbPath, options.fileMustExist ? { fileMustExist: true } : undefined)
    try {
      options.beforeBootstrap?.()
      const snapshot = bootstrapInlineChatDatabase(db, dbPath, now, {
        expectedDbCreatedAt: options.expectedDbCreatedAt
      })
      return new InlineChatDatabase(db, dbPath, snapshot, now)
    } catch (error) {
      db.close()
      throw error
    }
  }

  isOpen = (): boolean => !this.closed

  close(): void {
    if (this.closed) {
      return
    }
    this.closed = true
    this.db.close()
  }

  shrinkMemory(): void {
    if (!this.closed && !this.db.isTransaction) {
      try {
        this.db.pragma('shrink_memory')
      } catch {
        // Best-effort release of idle SQLite page cache.
      }
    }
  }

  getDbCreatedAt = (): number | null => this.read(() => this.openState.dbCreatedAt)

  readLiveDbCreatedAt = (): number | null =>
    this.runWatermarkSensitive(() => (this.openState.dbCreatedAt = readDbCreatedAt(this.db)))

  setRequestExpectedDbCreatedAt(expectedDbCreatedAt: number | null | undefined): void {
    this.requestExpectedDbCreatedAt = expectedDbCreatedAt
  }

  refreshSchemaAccess = (): SqliteSchemaAccess =>
    this.runWatermarkSensitive(() => {
      Object.assign(
        this.openState,
        refreshInlineChatDatabaseSchemaAccess(
          this.db,
          this.openState.schemaAccess,
          this.openState.dbCreatedAt,
          this.now
        )
      )
      return this.openState.schemaAccess
    })

  private runWatermarkSensitive<T>(action: () => T): T {
    this.assertOpen()
    try {
      return action()
    } catch (error) {
      if (error instanceof InlineChatDatabaseReplacedError) {
        this.openState.dbCreatedAt = null
      }
      throw error
    }
  }

  getThreadBySessionIdWritable(
    sessionId: string,
    expectedDbCreatedAt?: number | null
  ): DbTypes.InlineChatThreadRecord | null {
    this.assertOpen()
    return readThreadBySessionIdWritableInSnapshot({
      db: this.db,
      state: this.openState,
      now: this.now,
      sessionId,
      expectedDbCreatedAt
    })
  }

  checkIntegrity = (): boolean => !this.closed && checkInlineChatDatabaseIntegrity(this.db)

  countAnchorsForRepo(repoCommonDirKey: string, remoteKeys: readonly string[]): number {
    return this.read(() =>
      repoQueries.countAnchorsForRepoQuery(this.db, repoCommonDirKey, remoteKeys)
    )
  }

  listAnchorsForRepo(
    repoCommonDirKey: string,
    remoteKeys: readonly string[]
  ): DbTypes.InlineChatAnchorWithDetails[] {
    this.assertOpen()
    return repoQueries.listAnchorsForRepoWithBackfill({
      db: this.db,
      repoCommonDirKey,
      remoteKeys,
      isWritable: () => this.refreshSchemaAccess() !== 'read-only',
      backfill: (missingAnchorIds, normalizedRemotes) => {
        this.transaction(() =>
          writes.backfillAnchorRemotesInTx(this.db, missingAnchorIds, normalizedRemotes)
        )
      }
    })
  }

  backfillAnchorRemotes = (anchorIds: readonly string[], remoteKeys: readonly string[]): number =>
    this.transaction(() => writes.backfillAnchorRemotesInTx(this.db, anchorIds, remoteKeys))

  listActiveUncommittedAnchorsForWorktree = (
    ownerWorktreeKey: string
  ): DbTypes.InlineChatAnchorRecord[] =>
    this.read(() =>
      repoQueries.listActiveUncommittedAnchorsForWorktreeQuery(this.db, ownerWorktreeKey)
    )

  listTrunkTrackingForAnchor = (
    anchorId: string,
    repoCommonDirKey: string
  ): DbTypes.InlineChatAnchorTrackingRecord[] =>
    this.read(() => queries.selectTrackingForAnchor(this.db, anchorId, repoCommonDirKey))

  listTrunkTrackingForAnchors = (
    anchorIds: readonly string[],
    repoCommonDirKey: string
  ): DbTypes.InlineChatAnchorTrackingRecord[] =>
    this.read(() => queries.selectTrackingForAnchors(this.db, anchorIds, repoCommonDirKey))

  getAnchorById = (anchorId: string): DbTypes.InlineChatAnchorRecord | null =>
    this.read(() => queries.selectAnchorById(this.db, anchorId))

  getAnchorRemotes = (anchorId: string): string[] =>
    this.read(() => queries.selectRemotesForAnchor(this.db, anchorId))

  getAnchorWithDetails = (
    anchorId: string,
    repoCommonDirKey?: string
  ): DbTypes.InlineChatAnchorWithDetails | null =>
    this.read(() => repoQueries.selectAnchorWithDetails(this.db, anchorId, repoCommonDirKey))

  getThreadById = (threadId: string): DbTypes.InlineChatThreadRecord | null =>
    this.read(() => queries.selectThreadById(this.db, threadId))

  getThreadBySessionId = (sessionId: string): DbTypes.InlineChatThreadRecord | null =>
    this.read(() => queries.selectThreadBySessionId(this.db, sessionId))

  listThreadsForAnchor = (anchorId: string): DbTypes.InlineChatThreadRecord[] =>
    this.read(() => queries.selectThreadsForAnchor(this.db, anchorId))

  listAllThreadSessionIds = (): string[] =>
    this.read(() => queries.selectAllThreadSessionIds(this.db))

  createAnchorAndThread = (
    anchorInput: DbTypes.CreateInlineChatAnchorInput,
    threadInput: DbTypes.CreateInlineChatThreadInput
  ): DbTypes.CreateAnchorAndThreadResult =>
    this.transaction(() =>
      writes.createAnchorAndThreadInTx(this.db, anchorInput, threadInput, this.now())
    )

  createThreadOnAnchor = (
    anchorId: string,
    threadInput: DbTypes.CreateInlineChatThreadInput,
    remoteKeys: readonly string[] = []
  ): DbTypes.CreateThreadOnAnchorResult =>
    this.transaction(() =>
      writes.createThreadOnAnchorInTx(this.db, anchorId, threadInput, remoteKeys, this.now())
    )

  promoteUncommittedAnchor = (
    input: DbTypes.PromoteUncommittedAnchorInput
  ): DbTypes.AnchorMutationResult | null =>
    this.transaction(() => promotion.promoteUncommittedAnchorInTx(this.db, input, this.now()))

  advanceUncommittedAnchorBase = (
    input: DbTypes.AdvanceUncommittedAnchorBaseInput
  ): DbTypes.AnchorMutationResult | null =>
    this.transaction(() => promotion.advanceUncommittedAnchorBaseInTx(this.db, input, this.now()))

  markUncommittedAnchorOrphaned = (
    anchorId: string,
    updatedAt = this.now(),
    guard?: DbTypes.UncommittedAnchorGuard
  ): boolean =>
    this.transaction(() =>
      promotion.markUncommittedAnchorOrphanedInTx(this.db, anchorId, updatedAt, guard)
    )

  reanchorAnchor = (input: DbTypes.ReanchorAnchorInput): DbTypes.AnchorMutationResult | null =>
    this.transaction(() => reanchorAnchorInTx(this.db, input, this.now()))

  upsertTrunkTracking = (
    input: DbTypes.UpsertTrunkTrackingInput,
    predicates: DbTypes.TrunkTrackingEvictionPredicates
  ): DbTypes.UpsertTrunkTrackingResult =>
    this.transaction(() => upsertTrunkTrackingInTx(this.db, input, predicates, this.now()))

  touchTrunkTracking = (
    anchorId: string,
    repoCommonDirKey: string,
    branchRef: string,
    updatedAt = this.now(),
    guard?: DbTypes.TrunkTrackingAnchorGuard
  ): boolean =>
    this.transaction(() =>
      touchTrunkTrackingInTx(this.db, anchorId, repoCommonDirKey, branchRef, updatedAt, guard)
    )

  renameThread = (
    threadId: string,
    title: string,
    updatedAt = this.now(),
    options?: { onlyIfBlank?: boolean }
  ): DbTypes.InlineChatThreadRecord | null =>
    this.transaction(() =>
      mutations.renameThreadInTx(this.db, threadId, title, updatedAt, options?.onlyIfBlank === true)
    )

  updateThreadDeliveredInstructions = (
    threadId: string,
    deliveredInstructionsKey: string | null,
    deliveredInstructionsContext: string | null,
    updatedAt = this.now()
  ): boolean =>
    this.transaction(() =>
      mutations.updateThreadDeliveredInstructionsInTx(
        this.db,
        threadId,
        deliveredInstructionsKey,
        deliveredInstructionsContext,
        updatedAt
      )
    )

  deleteThread = (
    threadId: string,
    expected?: DbTypes.DeleteThreadExpected
  ): DbTypes.DeleteThreadResult =>
    this.transaction(() => mutations.deleteThreadInTx(this.db, threadId, expected))

  deleteThreadBySessionId = (sessionId: string): DbTypes.DeleteThreadResult =>
    this.transaction(() => mutations.deleteThreadBySessionIdInTx(this.db, sessionId))

  deleteAnchor = (
    anchorId: string,
    expectedThreads?: readonly DbTypes.DeleteAnchorExpectedThread[]
  ): DbTypes.DeleteAnchorResult =>
    this.transaction(() => mutations.deleteAnchorInTx(this.db, anchorId, expectedThreads))

  private read<T>(query: () => T): T {
    this.assertOpen()
    return query()
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('InlineChatDatabase is closed')
    }
  }

  private transaction<T>(write: () => T): T {
    this.assertOpen()
    return runInlineChatWriteTransaction({
      db: this.db,
      state: this.openState,
      now: this.now,
      expectedDbCreatedAt: this.requestExpectedDbCreatedAt,
      write
    })
  }
}

export function openInlineChatDatabase(
  dbPath: string,
  options?: DbTypes.InlineChatDatabaseOpenOptions
): InlineChatDatabase {
  return InlineChatDatabase.open(dbPath, options)
}
