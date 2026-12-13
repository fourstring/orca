import {
  getSharedInlineChatDbWorkerClient,
  type InlineChatDbWorkerClient
} from './db-worker/inline-chat-db-worker-client'
import type { InlineChatDatabaseClient } from './db-worker/inline-chat-db-client-interface'
import { InlineChatDatabaseReadOnlyError } from './inline-chat-database-types'
import { InlineChatUnavailableError } from './inline-chat-errors'
import { inlineChatFileExists } from './inline-chat-runtime-db-paths'

/** Manages lazy, coalesced opening and disposal of the worker-backed inline-chat SQLite handle. */
export class InlineChatDatabaseLifecycle {
  private db: InlineChatDatabaseClient | null = null
  private openingDb: Promise<InlineChatDatabaseClient> | null = null
  private disposePromise: Promise<void> | null = null
  private disposed = false

  constructor(
    private readonly deps: {
      isSqliteAvailable: () => boolean
      resolveDbPath: () => string
      dbWorkerClient?: InlineChatDbWorkerClient
      now: () => number
      onOpened: (db: InlineChatDatabaseClient) => void
    }
  ) {}

  peekOpen(): InlineChatDatabaseClient | null {
    return !this.disposed && this.db?.isOpen() ? this.db : null
  }

  async openIfExists(): Promise<InlineChatDatabaseClient | null> {
    if (this.disposed || !this.deps.isSqliteAvailable()) {
      return null
    }
    if (this.db?.isOpen()) {
      return this.db
    }
    if (this.openingDb) {
      try {
        const opened = await this.openingDb
        return !this.disposed && opened.isOpen() ? opened : null
      } catch {
        return null
      }
    }
    try {
      const dbPath = this.deps.resolveDbPath()
      if (dbPath !== ':memory:' && !(await inlineChatFileExists(dbPath))) {
        return null
      }
      return this.disposed ? null : await this.openOrGet(dbPath)
    } catch {
      return null
    }
  }

  async requireWritable(
    options: { createIfMissing?: boolean } = {}
  ): Promise<InlineChatDatabaseClient | null> {
    if (this.disposed) {
      throw new Error('InlineChatService is disposed')
    }
    if (!this.deps.isSqliteAvailable()) {
      throw new InlineChatUnavailableError()
    }
    const db =
      options.createIfMissing === false
        ? await this.openIfExists()
        : await this.openOrGet(this.deps.resolveDbPath())
    if (this.disposed) {
      throw new Error('InlineChatService is disposed')
    }
    if (db?.readOnly) {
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
      ? pendingOpen.then((opened) => opened.close()).catch(() => {})
      : Promise.resolve()
    this.disposePromise = Promise.all([closeExisting, closeOpening]).then(() => undefined)
    return this.disposePromise
  }

  private openOrGet(dbPath: string): Promise<InlineChatDatabaseClient> {
    if (this.db?.isOpen()) {
      return Promise.resolve(this.db)
    }
    if (this.openingDb) {
      return this.openingDb
    }
    const workerClient = this.deps.dbWorkerClient ?? getSharedInlineChatDbWorkerClient()
    const promise = workerClient
      .openDatabase(dbPath, { now: this.deps.now })
      .then(async (opened) => {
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
