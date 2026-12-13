import type { InlineChatDatabaseClient } from './db-worker/inline-chat-db-client-interface'
import type { InlineChatObservedHost } from './inline-chat-host-observer'
import type { InlineChatLifecycleMaintenance } from './inline-chat-lifecycle-maintenance'

/** Schedules at most one idle orphan-cleanup pass per bound host once an open writable DB exists. */
export class InlineChatOrphanSweepScheduler {
  private sweptHost: InlineChatObservedHost | null = null
  private sweepTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false

  constructor(
    private readonly deps: {
      isSqliteAvailable: () => boolean
      peekOpenDatabase: () => InlineChatDatabaseClient | null
      openDatabaseIfExists: () => Promise<InlineChatDatabaseClient | null>
      ensureMaintenance: (db: InlineChatDatabaseClient) => InlineChatLifecycleMaintenance
      getSameRuntimeHost: () => InlineChatObservedHost | null
      logger: Pick<Console, 'warn'>
    }
  ) {}

  resetHost(): void {
    this.sweptHost = null
  }

  scheduleIfReady(host: InlineChatObservedHost | null): void {
    if (this.disposed || !host || this.sweptHost === host || !this.deps.isSqliteAvailable()) {
      return
    }
    const openDb = this.deps.peekOpenDatabase()
    if (openDb) {
      this.scheduleWithDb(host, openDb)
      return
    }
    void this.deps
      .openDatabaseIfExists()
      .then((db) => {
        if (db && !this.disposed && this.sweptHost !== host) {
          this.scheduleWithDb(host, db)
        }
      })
      .catch((error: unknown) => {
        this.deps.logger.warn('[inline-chat] Failed to open DB for idle orphan sweep:', error)
      })
  }

  scheduleWithDbIfHostReady(db: InlineChatDatabaseClient): void {
    const host = this.deps.getSameRuntimeHost()
    if (host) {
      this.scheduleWithDb(host, db)
    }
  }

  dispose(): void {
    this.disposed = true
    if (this.sweepTimer !== null) {
      clearTimeout(this.sweepTimer)
      this.sweepTimer = null
    }
    this.sweptHost = null
  }

  private scheduleWithDb(host: InlineChatObservedHost, db: InlineChatDatabaseClient): void {
    if (this.disposed || this.sweptHost === host || !db.isOpen() || db.readOnly) {
      return
    }
    this.sweptHost = host
    const maintenance = this.deps.ensureMaintenance(db)
    if (this.sweepTimer !== null) {
      clearTimeout(this.sweepTimer)
    }
    this.sweepTimer = setTimeout(() => {
      this.sweepTimer = null
      if (!this.disposed) {
        void maintenance.sweepOrphans().catch((error: unknown) => {
          this.deps.logger.warn('[inline-chat] Idle orphan sweep failed:', error)
        })
      }
    }, 0)
    this.sweepTimer.unref?.()
  }
}
