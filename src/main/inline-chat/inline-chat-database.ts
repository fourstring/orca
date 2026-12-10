import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { hardenSqliteDatabaseFiles } from '../sqlite/harden-database-files'
import type { SqliteSchemaAccess } from '../sqlite/sqlite-schema-write-floor'
import SyncDatabase, { isSqliteAvailable } from '../sqlite/sync-database'
import {
  deleteAnchorInTx,
  deleteThreadBySessionIdInTx,
  deleteThreadInTx,
  renameThreadInTx,
  updateThreadDeliveredInstructionsInTx
} from './inline-chat-database-deletes'
import {
  advanceUncommittedAnchorBaseInTx,
  markUncommittedAnchorOrphanedInTx,
  promoteUncommittedAnchorInTx
} from './inline-chat-database-promotion'
import {
  normalizeRemoteKeys,
  selectAllThreadSessionIds,
  selectAnchorById,
  selectRemotesForAnchor,
  selectThreadById,
  selectThreadBySessionId,
  selectThreadsForAnchor,
  selectTrackingForAnchor
} from './inline-chat-database-queries'
import { reanchorAnchorInTx } from './inline-chat-database-reanchor'
import {
  collectMissingRemoteAnchorIds,
  countAnchorsForRepoQuery,
  listActiveUncommittedAnchorsForWorktreeQuery,
  selectAnchorsForRepoWithDetails,
  selectAnchorWithDetails
} from './inline-chat-database-repo-queries'
import { parseInlineChatReanchorHistory } from './inline-chat-database-rows'
import {
  checkInlineChatDatabaseIntegrity,
  computeInlineChatDedupKey,
  ensureInlineChatDbCreatedAt,
  INLINE_CHAT_MIGRATIONS,
  MAX_TRUNK_TRACKING_ROWS_PER_ANCHOR_STORE,
  migrateInlineChatDatabase
} from './inline-chat-database-schema'
import { touchTrunkTrackingInTx, upsertTrunkTrackingInTx } from './inline-chat-database-tracking'
import { InlineChatDatabaseReadOnlyError } from './inline-chat-database-types'
import type * as DbTypes from './inline-chat-database-types'
import {
  backfillAnchorRemotesInTx,
  createAnchorAndThreadInTx,
  createThreadOnAnchorInTx
} from './inline-chat-database-writes'

export {
  computeInlineChatDedupKey,
  INLINE_CHAT_MIGRATIONS,
  InlineChatDatabaseReadOnlyError,
  isSqliteAvailable,
  MAX_TRUNK_TRACKING_ROWS_PER_ANCHOR_STORE,
  parseInlineChatReanchorHistory
}
export type * from './inline-chat-database-types'

export class InlineChatDatabase {
  private closed = false
  readonly readOnly: boolean

  private constructor(
    private readonly db: SyncDatabase,
    readonly dbPath: string,
    readonly schemaAccess: SqliteSchemaAccess,
    private readonly dbCreatedAt: number,
    private readonly now: () => number
  ) {
    this.readOnly = schemaAccess === 'read-only'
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
      // Set busy_timeout before WAL/migration so concurrent startup waits instead of failing fast.
      db.pragma('busy_timeout = 5000')
      db.pragma('journal_mode = WAL')
      db.pragma('foreign_keys = ON')
      const schemaAccess = migrateInlineChatDatabase(db)
      const dbCreatedAt = ensureInlineChatDbCreatedAt(db, now(), schemaAccess)
      if (dbPath !== ':memory:') {
        hardenSqliteDatabaseFiles(dbPath)
      }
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

  getDbCreatedAt(): number {
    this.assertOpen()
    return this.dbCreatedAt
  }

  checkIntegrity(): boolean {
    return !this.closed && checkInlineChatDatabaseIntegrity(this.db)
  }

  countAnchorsForRepo(repoCommonDirKey: string, remoteKeys: readonly string[]): number {
    this.assertOpen()
    return countAnchorsForRepoQuery(this.db, repoCommonDirKey, remoteKeys)
  }

  listAnchorsForRepo(
    repoCommonDirKey: string,
    remoteKeys: readonly string[]
  ): DbTypes.InlineChatAnchorWithDetails[] {
    this.assertOpen()
    const normalizedRemotes = normalizeRemoteKeys(remoteKeys)
    const items = selectAnchorsForRepoWithDetails(this.db, repoCommonDirKey, normalizedRemotes)
    if (this.readOnly || normalizedRemotes.length === 0 || items.length === 0) {
      return items
    }
    const missingAnchorIds = collectMissingRemoteAnchorIds(items, normalizedRemotes)
    if (missingAnchorIds.length === 0) {
      return items
    }
    this.transaction(() => backfillAnchorRemotesInTx(this.db, missingAnchorIds, normalizedRemotes))
    const backfilled = new Set(missingAnchorIds)
    return items.map((item) =>
      backfilled.has(item.anchor.id)
        ? { ...item, remoteKeys: normalizeRemoteKeys([...item.remoteKeys, ...normalizedRemotes]) }
        : item
    )
  }

  backfillAnchorRemotes(anchorIds: readonly string[], remoteKeys: readonly string[]): number {
    return this.transaction(() => backfillAnchorRemotesInTx(this.db, anchorIds, remoteKeys))
  }

  listActiveUncommittedAnchorsForWorktree(
    ownerWorktreeKey: string
  ): DbTypes.InlineChatAnchorRecord[] {
    this.assertOpen()
    return listActiveUncommittedAnchorsForWorktreeQuery(this.db, ownerWorktreeKey)
  }

  listTrunkTrackingForAnchor(
    anchorId: string,
    repoCommonDirKey: string
  ): DbTypes.InlineChatAnchorTrackingRecord[] {
    this.assertOpen()
    return selectTrackingForAnchor(this.db, anchorId, repoCommonDirKey)
  }

  getAnchorById(anchorId: string): DbTypes.InlineChatAnchorRecord | null {
    this.assertOpen()
    return selectAnchorById(this.db, anchorId)
  }

  getAnchorRemotes(anchorId: string): string[] {
    this.assertOpen()
    return selectRemotesForAnchor(this.db, anchorId)
  }

  getAnchorWithDetails(
    anchorId: string,
    repoCommonDirKey?: string
  ): DbTypes.InlineChatAnchorWithDetails | null {
    this.assertOpen()
    return selectAnchorWithDetails(this.db, anchorId, repoCommonDirKey)
  }

  getThreadById(threadId: string): DbTypes.InlineChatThreadRecord | null {
    this.assertOpen()
    return selectThreadById(this.db, threadId)
  }

  getThreadBySessionId(sessionId: string): DbTypes.InlineChatThreadRecord | null {
    this.assertOpen()
    return selectThreadBySessionId(this.db, sessionId)
  }

  listThreadsForAnchor(anchorId: string): DbTypes.InlineChatThreadRecord[] {
    this.assertOpen()
    return selectThreadsForAnchor(this.db, anchorId)
  }

  listAllThreadSessionIds(): string[] {
    this.assertOpen()
    return selectAllThreadSessionIds(this.db)
  }

  createAnchorAndThread(
    anchorInput: DbTypes.CreateInlineChatAnchorInput,
    threadInput: DbTypes.CreateInlineChatThreadInput
  ): DbTypes.CreateAnchorAndThreadResult {
    return this.transaction(() =>
      createAnchorAndThreadInTx(this.db, anchorInput, threadInput, this.now())
    )
  }

  createThreadOnAnchor(
    anchorId: string,
    threadInput: DbTypes.CreateInlineChatThreadInput,
    remoteKeys: readonly string[] = []
  ): DbTypes.CreateThreadOnAnchorResult {
    return this.transaction(() =>
      createThreadOnAnchorInTx(this.db, anchorId, threadInput, remoteKeys, this.now())
    )
  }

  promoteUncommittedAnchor(
    input: DbTypes.PromoteUncommittedAnchorInput
  ): DbTypes.AnchorMutationResult | null {
    return this.transaction(() => promoteUncommittedAnchorInTx(this.db, input, this.now()))
  }

  advanceUncommittedAnchorBase(
    input: DbTypes.AdvanceUncommittedAnchorBaseInput
  ): DbTypes.AnchorMutationResult | null {
    return this.transaction(() => advanceUncommittedAnchorBaseInTx(this.db, input, this.now()))
  }

  markUncommittedAnchorOrphaned(anchorId: string, updatedAt = this.now()): boolean {
    return this.transaction(() => markUncommittedAnchorOrphanedInTx(this.db, anchorId, updatedAt))
  }

  reanchorAnchor(input: DbTypes.ReanchorAnchorInput): DbTypes.AnchorMutationResult | null {
    return this.transaction(() => reanchorAnchorInTx(this.db, input, this.now()))
  }

  upsertTrunkTracking(
    input: DbTypes.UpsertTrunkTrackingInput,
    predicates: DbTypes.TrunkTrackingEvictionPredicates
  ): DbTypes.UpsertTrunkTrackingResult {
    return this.transaction(() => upsertTrunkTrackingInTx(this.db, input, predicates, this.now()))
  }

  touchTrunkTracking(
    anchorId: string,
    repoCommonDirKey: string,
    branchRef: string,
    updatedAt = this.now()
  ): boolean {
    return this.transaction(() =>
      touchTrunkTrackingInTx(this.db, anchorId, repoCommonDirKey, branchRef, updatedAt)
    )
  }

  renameThread(
    threadId: string,
    title: string,
    updatedAt = this.now()
  ): DbTypes.InlineChatThreadRecord | null {
    return this.transaction(() => renameThreadInTx(this.db, threadId, title, updatedAt))
  }

  updateThreadDeliveredInstructions(
    threadId: string,
    deliveredInstructionsKey: string | null,
    deliveredInstructionsContext: string | null,
    updatedAt = this.now()
  ): boolean {
    return this.transaction(() =>
      updateThreadDeliveredInstructionsInTx(
        this.db,
        threadId,
        deliveredInstructionsKey,
        deliveredInstructionsContext,
        updatedAt
      )
    )
  }

  deleteThread(threadId: string): DbTypes.DeleteThreadResult {
    return this.transaction(() => deleteThreadInTx(this.db, threadId))
  }

  deleteThreadBySessionId(sessionId: string): DbTypes.DeleteThreadResult {
    return this.transaction(() => deleteThreadBySessionIdInTx(this.db, sessionId))
  }

  deleteAnchor(anchorId: string): DbTypes.DeleteAnchorResult {
    return this.transaction(() => deleteAnchorInTx(this.db, anchorId))
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('InlineChatDatabase is closed')
    }
  }

  private transaction<T>(write: () => T): T {
    this.assertOpen()
    if (this.readOnly) {
      throw new InlineChatDatabaseReadOnlyError()
    }
    this.db.exec('BEGIN IMMEDIATE')
    try {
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
