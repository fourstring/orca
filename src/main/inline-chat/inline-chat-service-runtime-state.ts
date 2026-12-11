import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { OrcaChatDeleteResult } from '../../shared/agent-session/chat-deletion/orca-chat-delete'
import { hasAppEnvironment } from '../../shared/app-lifecycle/app-environment'
import { journalDomainDatabasePath } from '../native-chat/agent-session-journal/database/journal-host-database'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { getProfileUserDataPath } from '../orca-profiles/profile-storage-paths'
import { peekOpenedAgentSessionRecordStore } from '../runtime/agent-session/records/agent-session-record-store-slot'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { isSqliteAvailable as defaultIsSqliteAvailable } from '../sqlite/sync-database'
import {
  InlineChatDatabaseReadOnlyError,
  openInlineChatDatabase,
  type InlineChatDatabase
} from './inline-chat-database'
import { InlineChatUnavailableError } from './inline-chat-errors'
import type { InlineChatEventBus } from './inline-chat-event-bus'
import { InlineChatHostObserver, type InlineChatObservedHost } from './inline-chat-host-observer'
import {
  createInlineChatLifecycleMaintenance,
  type InlineChatLifecycleMaintenance
} from './inline-chat-lifecycle-maintenance'
import { defaultInlineChatDomainDbPath } from './inline-chat-provider-handle-index'
import {
  createInlineChatSessionBridge,
  type InlineChatSessionBridge
} from './inline-chat-session-bridge'
import {
  emitThreadLiveStateEventForSession,
  emitThreadMessageCountEventForSession,
  type MetadataReadContext
} from './inline-chat-service-projections'

export const INLINE_CHAT_DATABASE_FILENAME = 'inline-chats.db'

export type InlineChatRuntimeStateDeps = {
  runtime: OrcaRuntimeService
  eventBus: InlineChatEventBus
  dbPath?: string
  domainDbPath?: string | null
  isSqliteAvailable?: () => boolean
  getHost?: () => InlineChatObservedHost | null
  ensureHost?: () => Promise<StructuredAgentSessionHost>
  deleteOrcaChat?: (sessionId: string) => Promise<OrcaChatDeleteResult>
  subscribeHostChanged?: (listener: () => void) => () => void
  approvalTimeoutMs?: number
  orphanMinAgeMs?: number
  platform: NodeJS.Platform
  now: () => number
  logger: Pick<Console, 'warn'>
}

/** Manages lazy SQLite lifecycle, same-runtime host observation, watchdog, orphan sweep, and bridge wiring. */
export class InlineChatServiceRuntimeState {
  readonly isSqliteAvailable: () => boolean
  readonly hostObserver: InlineChatHostObserver
  private db: InlineChatDatabase | null = null
  private sessionBridge: InlineChatSessionBridge | null = null
  private maintenance: InlineChatLifecycleMaintenance | null = null
  private sweptHost: InlineChatObservedHost | null = null
  private sweepTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false

  constructor(private readonly deps: InlineChatRuntimeStateDeps) {
    this.isSqliteAvailable = deps.isSqliteAvailable ?? defaultIsSqliteAvailable
    this.hostObserver = new InlineChatHostObserver({
      getHost: deps.getHost,
      subscribeHostChanged: deps.subscribeHostChanged,
      isHostInSameRuntime: (host) => this.isHostInSameRuntime(host),
      onLiveStateChanged: (sessionId, liveState) => {
        if (this.deps.eventBus.subscriberCount() > 0) {
          emitThreadLiveStateEventForSession({
            db: this.openDatabaseIfExists(),
            eventBus: this.deps.eventBus,
            sessionId,
            liveState
          })
        }
      },
      onPendingApproval: (sessionId, prompt) => {
        const db = this.openDatabaseIfExists()
        if (db) {
          this.ensureMaintenance(db).onPendingApproval(sessionId, prompt)
        }
      },
      onApprovalCleared: (sessionId) => this.maintenance?.onApprovalCleared(sessionId),
      onSubscriberCountChanged: (sessionId, count) =>
        this.maintenance?.onSubscriberCountChanged(sessionId, count),
      onTurnCompleted: (sessionId, turnId) => this.emitThreadMessageCountUpdate(sessionId, turnId),
      onHostBound: (host) => this.scheduleOrphanSweepIfReady(host),
      logger: deps.logger
    })
    this.hostObserver.syncHostBinding()
  }

  resolveDbPath(): string {
    if (this.deps.dbPath) {
      return this.deps.dbPath
    }
    if (!hasAppEnvironment()) {
      throw new Error('Cannot resolve default inline-chats.db path before app environment is ready')
    }
    return join(getProfileUserDataPath(), INLINE_CHAT_DATABASE_FILENAME)
  }

  resolveDomainDbPath(): string | null {
    if (this.deps.domainDbPath !== undefined) {
      return this.deps.domainDbPath
    }
    const host = this.getSameRuntimeHost()
    if (host?.deps.journalDatabase?.stateDirectory) {
      return journalDomainDatabasePath(host.deps.journalDatabase.stateDirectory)
    }
    if (this.deps.dbPath && this.deps.dbPath !== ':memory:') {
      return journalDomainDatabasePath(dirname(this.deps.dbPath))
    }
    return defaultInlineChatDomainDbPath()
  }

  isHostInSameRuntime(host: InlineChatObservedHost): boolean {
    if (this.deps.getHost !== undefined) {
      return true
    }
    const hostStateDir = host.deps.journalDatabase?.stateDirectory
    if (!hostStateDir) {
      return false
    }
    try {
      const dbPath = this.resolveDbPath()
      const norm = (dir: string) =>
        this.deps.platform === 'win32' ? resolve(dir).toLowerCase() : resolve(dir)
      return dbPath !== ':memory:' && norm(dirname(dbPath)) === norm(hostStateDir)
    } catch {
      return false
    }
  }

  getSameRuntimeHost(): InlineChatObservedHost | null {
    const candidate = (this.deps.getHost ?? getStructuredAgentSessionHost)()
    return candidate && this.isHostInSameRuntime(candidate) ? candidate : null
  }

  openDatabaseIfExists(): InlineChatDatabase | null {
    if (this.disposed || !this.isSqliteAvailable()) {
      return null
    }
    if (this.db?.isOpen()) {
      return this.db
    }
    try {
      const dbPath = this.resolveDbPath()
      return dbPath === ':memory:' || existsSync(dbPath) ? this.openOrGetDatabase(dbPath) : null
    } catch {
      return null
    }
  }

  requireWritableDatabase(options: { createIfMissing?: boolean } = {}): InlineChatDatabase | null {
    if (this.disposed) {
      throw new Error('InlineChatService is disposed')
    }
    if (!this.isSqliteAvailable()) {
      throw new InlineChatUnavailableError()
    }
    const db =
      options.createIfMissing === false
        ? this.openDatabaseIfExists()
        : this.openOrGetDatabase(this.resolveDbPath())
    if (db?.readOnly) {
      throw new InlineChatDatabaseReadOnlyError()
    }
    return db
  }

  async ensureHost(): Promise<StructuredAgentSessionHost> {
    if (this.deps.ensureHost) {
      return this.deps.ensureHost()
    }
    const existing = getStructuredAgentSessionHost()
    if (existing && this.isHostInSameRuntime(existing)) {
      return existing
    }
    await this.deps.runtime.ensureStructuredAgentSessionHost()
    const installed = getStructuredAgentSessionHost()
    if (!installed || !this.isHostInSameRuntime(installed)) {
      throw new Error('StructuredAgentSessionHost failed to install for inline chat')
    }
    return installed
  }

  ensureSessionBridge(db: InlineChatDatabase): InlineChatSessionBridge {
    if (this.sessionBridge) {
      return this.sessionBridge
    }
    const domainDbPath = this.resolveDomainDbPath()
    this.sessionBridge = createInlineChatSessionBridge({
      db,
      runtime: this.deps.runtime,
      ensureHost: () => this.ensureHost(),
      deleteOrcaChat: this.deps.deleteOrcaChat,
      domainDbPath: domainDbPath ?? undefined,
      now: this.deps.now,
      logger: this.deps.logger
    })
    return this.sessionBridge
  }

  ensureMaintenance(db: InlineChatDatabase): InlineChatLifecycleMaintenance {
    if (this.maintenance) {
      return this.maintenance
    }
    const bridge = this.ensureSessionBridge(db)
    this.maintenance = createInlineChatLifecycleMaintenance({
      inlineChatDb: db,
      deleteSession: (sessionId) => bridge.deleteSession(sessionId),
      getHost: () => this.getSameRuntimeHost(),
      domainDbPath: this.resolveDomainDbPath(),
      orphanMinAgeMs: this.deps.orphanMinAgeMs,
      approvalTimeoutMs: this.deps.approvalTimeoutMs,
      now: this.deps.now,
      isPromptStillPending: (sessionId, prompt) =>
        this.hostObserver.isPromptStillPending(sessionId, prompt),
      logger: this.deps.logger
    })
    return this.maintenance
  }

  scheduleOrphanSweepIfReady(host: InlineChatObservedHost | null): void {
    if (this.disposed || !host || this.sweptHost === host || !this.isSqliteAvailable()) {
      return
    }
    const db = this.openDatabaseIfExists()
    if (!db || !db.isOpen() || db.readOnly) {
      return
    }
    this.sweptHost = host
    const maintenance = this.ensureMaintenance(db)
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

  metadataContext(): MetadataReadContext {
    return {
      host: this.getSameRuntimeHost(),
      openedStore: peekOpenedAgentSessionRecordStore(),
      domainDbPath: this.resolveDomainDbPath(),
      sqliteAvailable: this.isSqliteAvailable(),
      liveStates: this.hostObserver.getLiveStateMap(),
      logger: this.deps.logger
    }
  }

  forgetSession(sessionId: string): void {
    this.hostObserver.forgetSession(sessionId)
    this.deps.eventBus.forgetSessionTurnUpdates(sessionId)
  }

  emitThreadMessageCountUpdate(sessionId: string, turnId?: string): void {
    if (
      this.deps.eventBus.subscriberCount() === 0 ||
      (turnId && !this.deps.eventBus.claimTurnUpdate(sessionId, turnId))
    ) {
      return
    }
    emitThreadMessageCountEventForSession({
      db: this.openDatabaseIfExists(),
      eventBus: this.deps.eventBus,
      sessionId,
      ctx: this.metadataContext(),
      updatedAt: this.deps.now()
    })
  }

  dispose(): void {
    if (this.disposed) {
      return
    }
    this.disposed = true
    if (this.sweepTimer !== null) {
      clearTimeout(this.sweepTimer)
      this.sweepTimer = null
    }
    this.hostObserver.dispose()
    this.maintenance?.dispose()
    this.maintenance = this.sessionBridge = null
    this.db?.close()
    this.db = null
  }

  private openOrGetDatabase(dbPath: string): InlineChatDatabase {
    if (this.db?.isOpen()) {
      return this.db
    }
    const opened = openInlineChatDatabase(dbPath, { now: this.deps.now })
    this.db = opened
    this.sessionBridge = null
    this.maintenance?.dispose()
    this.maintenance = null
    this.sweptHost = null
    this.scheduleOrphanSweepIfReady(this.getSameRuntimeHost())
    return opened
  }
}
