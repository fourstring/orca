import {
  getSharedInlineChatDbWorkerClient,
  type InlineChatDbWorkerClient
} from './db-worker/inline-chat-db-worker-client'
import type { InlineChatDatabaseClient } from './db-worker/inline-chat-db-client-interface'
import {
  InlineChatDatabaseReadOnlyError,
  InlineChatDatabaseReplacedError
} from './inline-chat-database-types'
import { InlineChatUnavailableError } from './inline-chat-errors'
import {
  checkInlineChatFileIdentityStrict,
  inlineChatFileExists
} from './inline-chat-runtime-db-paths'

/** Manages lazy, coalesced opening and disposal of the worker-backed inline-chat SQLite handle. */
export class InlineChatDatabaseLifecycle {
  private db: InlineChatDatabaseClient | null = null
  private openingDb: Promise<InlineChatDatabaseClient | null> | null = null
  private disposePromise: Promise<void> | null = null
  private disposed = false

  constructor(
    private readonly deps: {
      isSqliteAvailable: () => boolean
      resolveDbPath: () => string
      dbWorkerClient?: InlineChatDbWorkerClient
      now: () => number
      onOpened: (db: InlineChatDatabaseClient) => void
      onDropped?: (stale: InlineChatDatabaseClient) => void
    }
  ) {}

  peekOpen(): InlineChatDatabaseClient | null {
    return !this.disposed && this.db?.isOpen() && !this.db.fileReplaced ? this.db : null
  }

  /** Optional best-effort read acquisition: returns null on missing DB or transient open failure. */
  async openIfExists(): Promise<InlineChatDatabaseClient | null> {
    if (this.disposed || !this.deps.isSqliteAvailable()) {
      return null
    }
    if (this.db?.isOpen() && !this.db.fileReplaced) {
      return this.db
    }
    if (this.db?.fileReplaced) {
      await this.dropStaleHandle(this.db)
    }
    if (this.openingDb) {
      try {
        const opened = await this.openingDb
        return !this.disposed && opened?.isOpen() && !opened.fileReplaced ? opened : null
      } catch {
        return null
      }
    }
    try {
      const dbPath = this.deps.resolveDbPath()
      if (dbPath !== ':memory:' && !(await inlineChatFileExists(dbPath))) {
        return null
      }
      return this.disposed ? null : await this.openOrGet(dbPath, false)
    } catch {
      return null
    }
  }

  /**
   * Strict mutation acquisition: verifies live physical open state and writability in the worker.
   * When `createIfMissing === false`, returns `null` ONLY on confirmed ENOENT and propagates worker,
   * permission, corruption, and transport errors.
   */
  async requireWritable(
    options: { createIfMissing?: boolean } = {}
  ): Promise<InlineChatDatabaseClient | null> {
    if (this.disposed) {
      throw new Error('InlineChatService is disposed')
    }
    if (!this.deps.isSqliteAvailable()) {
      throw new InlineChatUnavailableError()
    }
    const createIfMissing = options.createIfMissing !== false
    const cached = this.db
    if (cached?.isOpen()) {
      try {
        const state = await cached.refreshOpenState()
        if (this.disposed) {
          throw new Error('InlineChatService is disposed')
        }
        if (state.readOnly) {
          throw new InlineChatDatabaseReadOnlyError()
        }
        return cached
      } catch (error) {
        if (error instanceof InlineChatDatabaseReplacedError) {
          await this.dropStaleHandle(cached)
        }
        throw error
      }
    }
    const dbPath = this.deps.resolveDbPath()
    let expectedFileIdentity: string | undefined
    if (!createIfMissing && dbPath !== ':memory:' && !this.openingDb) {
      const observedIdentity = await checkInlineChatFileIdentityStrict(dbPath)
      if (observedIdentity === null) {
        return null
      }
      expectedFileIdentity = observedIdentity
    }
    let db = await this.openOrGet(dbPath, createIfMissing, expectedFileIdentity)
    if (!db && createIfMissing) {
      db = await this.openOrGet(dbPath, true)
    }
    if (this.disposed) {
      throw new Error('InlineChatService is disposed')
    }
    if (!db) {
      return null
    }
    if (db.readOnly) {
      throw new InlineChatDatabaseReadOnlyError()
    }
    return db
  }

  dispose(): Promise<void> {
    if (this.disposePromise) {
      return this.disposePromise
    }
    this.disposed = true
    const db = this.db
    this.db = null
    const pendingOpen = this.openingDb
    this.openingDb = null
    const closeExisting = db ? db.close().catch(() => {}) : Promise.resolve()
    const closeOpening = pendingOpen
      ? pendingOpen.then((opened) => opened?.close()).catch(() => {})
      : Promise.resolve()
    this.disposePromise = Promise.all([closeExisting, closeOpening]).then(() => undefined)
    return this.disposePromise
  }

  async dropIfReplaced(handle?: InlineChatDatabaseClient): Promise<void> {
    const target = handle ?? this.db
    if (target?.fileReplaced) {
      await this.dropStaleHandle(target)
    }
  }

  private async dropStaleHandle(stale: InlineChatDatabaseClient): Promise<void> {
    if (this.db === stale) {
      this.db = null
      this.deps.onDropped?.(stale)
    }
    await stale.close().catch(() => {})
  }

  private openOrGet(
    dbPath: string,
    createIfMissing: boolean,
    expectedFileIdentity?: string
  ): Promise<InlineChatDatabaseClient | null> {
    if (this.db?.isOpen() && !this.db.fileReplaced) {
      return Promise.resolve(this.db)
    }
    if (this.openingDb) {
      return this.openingDb
    }
    const workerClient = this.deps.dbWorkerClient ?? getSharedInlineChatDbWorkerClient()
    const openPromise = createIfMissing
      ? workerClient.openDatabase(dbPath, { now: this.deps.now })
      : workerClient.openDatabaseIfExists(dbPath, {
          now: this.deps.now,
          ...(expectedFileIdentity !== undefined ? { expectedFileIdentity } : {})
        })
    const promise = openPromise
      .then(async (opened) => {
        if (!opened) {
          return null
        }
        if (this.disposed) {
          await opened.close().catch(() => {})
          throw new Error('InlineChatService is disposed')
        }
        this.db = opened
        this.deps.onOpened(opened)
        return opened
      })
      .finally(() => {
        if (this.openingDb === promise) {
          this.openingDb = null
        }
      })
    this.openingDb = promise
    return promise
  }
}
