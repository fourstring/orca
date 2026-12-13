import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { sqliteSchemaAccess, type SqliteSchemaAccess } from '../sqlite/sqlite-schema-write-floor'
import SyncDatabase from '../sqlite/sync-database'
import * as mutations from './inline-chat-database-mutations'
import * as promotion from './inline-chat-database-promotion'
import * as queries from './inline-chat-database-queries'
import { reanchorAnchorInTx } from './inline-chat-database-reanchor'
import * as repoQueries from './inline-chat-database-repo-queries'
import {
  bootstrapInlineChatDatabase,
  checkInlineChatDatabaseIntegrity,
  INLINE_CHAT_MIGRATIONS,
  refreshInlineChatDatabaseSchemaAccess
} from './inline-chat-database-schema'
import { touchTrunkTrackingInTx, upsertTrunkTrackingInTx } from './inline-chat-database-tracking'
import { InlineChatDatabaseReadOnlyError } from './inline-chat-database-types'
import type * as DbTypes from './inline-chat-database-types'
import * as writes from './inline-chat-database-writes'

export { isSqliteAvailable } from '../sqlite/sqlite-availability'
export { parseInlineChatReanchorHistory } from './inline-chat-database-rows'
export {
  computeInlineChatDedupKey,
  computeOrphanedAnchorDedupKey,
  INLINE_CHAT_MIGRATIONS,
  MAX_TRUNK_TRACKING_ROWS_PER_ANCHOR_STORE
} from './inline-chat-database-schema'
export { InlineChatDatabaseReadOnlyError }
export type * from './inline-chat-database-types'

export class InlineChatDatabase {
  private closed = false
  private _schemaAccess: SqliteSchemaAccess
  private _dbCreatedAt: number | null

  private constructor(
    private readonly db: SyncDatabase,
    readonly dbPath: string,
    schemaAccess: SqliteSchemaAccess,
    dbCreatedAt: number | null,
    private readonly now: () => number
  ) {
    this._schemaAccess = schemaAccess
    this._dbCreatedAt = dbCreatedAt
  }

  get schemaAccess(): SqliteSchemaAccess {
    return this._schemaAccess
  }

  get readOnly(): boolean {
    return this._schemaAccess === 'read-only'
  }

  static open(
    dbPath: string,
    options: DbTypes.InlineChatDatabaseOpenOptions = {}
  ): InlineChatDatabase {
    const now = options.now ?? Date.now
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true })
    }
    const db = new SyncDatabase(dbPath)
    try {
      const { schemaAccess, dbCreatedAt } = bootstrapInlineChatDatabase(db, dbPath, now)
      return new InlineChatDatabase(db, dbPath, schemaAccess, dbCreatedAt, now)
    } catch (error) {
      db.close()
      throw error
    }
  }

  isOpen(): boolean {
    return !this.closed
  }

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

  getDbCreatedAt(): number | null {
    this.assertOpen()
    return this._dbCreatedAt
  }

  /** Re-probes PRAGMA user_version / write_floor so externally upgraded or restored files reflect live access. */
  refreshSchemaAccess(): SqliteSchemaAccess {
    this.assertOpen()
    const next = refreshInlineChatDatabaseSchemaAccess(
      this.db,
      this._schemaAccess,
      this._dbCreatedAt,
      this.now
    )
    this._schemaAccess = next.schemaAccess
    this._dbCreatedAt = next.dbCreatedAt
    return this._schemaAccess
  }

  checkIntegrity(): boolean {
    return !this.closed && checkInlineChatDatabaseIntegrity(this.db)
  }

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
    const normalizedRemotes = queries.normalizeRemoteKeys(remoteKeys)
    const items = repoQueries.selectAnchorsForRepoWithDetails(
      this.db,
      repoCommonDirKey,
      normalizedRemotes
    )
    if (
      this.refreshSchemaAccess() === 'read-only' ||
      normalizedRemotes.length === 0 ||
      items.length === 0
    ) {
      return items
    }
    const missingAnchorIds = repoQueries.collectMissingRemoteAnchorIds(
      items,
      repoCommonDirKey,
      normalizedRemotes
    )
    if (missingAnchorIds.length === 0) {
      return items
    }
    this.transaction(() =>
      writes.backfillAnchorRemotesInTx(this.db, missingAnchorIds, normalizedRemotes)
    )
    const backfilled = new Set(missingAnchorIds)
    for (const item of items) {
      if (backfilled.has(item.anchor.id)) {
        item.remoteKeys = queries.normalizeRemoteKeys([...item.remoteKeys, ...normalizedRemotes])
      }
    }
    return items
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

  deleteThread = (threadId: string): DbTypes.DeleteThreadResult =>
    this.transaction(() => mutations.deleteThreadInTx(this.db, threadId))

  deleteThreadBySessionId = (sessionId: string): DbTypes.DeleteThreadResult =>
    this.transaction(() => mutations.deleteThreadBySessionIdInTx(this.db, sessionId))

  deleteAnchor = (anchorId: string): DbTypes.DeleteAnchorResult =>
    this.transaction(() => mutations.deleteAnchorInTx(this.db, anchorId))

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
    if (this.refreshSchemaAccess() === 'read-only') {
      throw new InlineChatDatabaseReadOnlyError()
    }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (sqliteSchemaAccess(this.db, INLINE_CHAT_MIGRATIONS.length) === 'read-only') {
        this.db.exec('ROLLBACK')
        this._schemaAccess = 'read-only'
        this.db.pragma('query_only = ON')
        throw new InlineChatDatabaseReadOnlyError()
      }
      const result = write()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.db.isTransaction) {
        this.db.exec('ROLLBACK')
      }
      throw error
    }
  }
}

export function openInlineChatDatabase(
  dbPath: string,
  options?: DbTypes.InlineChatDatabaseOpenOptions
): InlineChatDatabase {
  return InlineChatDatabase.open(dbPath, options)
}
