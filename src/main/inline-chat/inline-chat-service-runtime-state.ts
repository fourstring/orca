import type { OrcaChatDeleteResult } from '../../shared/agent-session/chat-deletion/orca-chat-delete'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { peekOpenedAgentSessionRecordStore } from '../runtime/agent-session/records/agent-session-record-store-slot'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { isSqliteAvailable as defaultIsSqliteAvailable } from '../sqlite/sqlite-availability'
import type { InlineChatDatabaseClient } from './db-worker/inline-chat-db-client-interface'
import type { InlineChatDbWorkerClient } from './db-worker/inline-chat-db-worker-client'
import { InlineChatDatabaseLifecycle } from './inline-chat-database-lifecycle'
import type { InlineChatEventBus } from './inline-chat-event-bus'
import { InlineChatHostObserver, type InlineChatObservedHost } from './inline-chat-host-observer'
import {
  createInlineChatLifecycleMaintenance,
  type InlineChatLifecycleMaintenance
} from './inline-chat-lifecycle-maintenance'
import { InlineChatOrphanSweepScheduler } from './inline-chat-orphan-sweep-scheduler'
import {
  getInlineChatSameRuntimeHost,
  isInlineChatHostInSameRuntime,
  resolveInlineChatDbPath,
  resolveInlineChatDomainDbPath
} from './inline-chat-runtime-db-paths'
import {
  createInlineChatSessionBridge,
  type InlineChatSessionBridge
} from './inline-chat-session-bridge'
import {
  emitThreadLiveStateEventForSession,
  emitThreadMessageCountEventForSession,
  type MetadataReadContext
} from './inline-chat-service-projections'

export { INLINE_CHAT_DATABASE_FILENAME } from './inline-chat-runtime-db-paths'

export type InlineChatRuntimeStateDeps = {
  runtime: OrcaRuntimeService
  eventBus: InlineChatEventBus
  dbPath?: string
  domainDbPath?: string | null
  dbWorkerClient?: InlineChatDbWorkerClient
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

/** Manages lazy worker-backed SQLite lifecycle, same-runtime host observation, watchdog, orphan sweep, and bridge wiring. */
export class InlineChatServiceRuntimeState {
  readonly isSqliteAvailable: () => boolean
  readonly hostObserver: InlineChatHostObserver
  private readonly dbLifecycle: InlineChatDatabaseLifecycle
  private readonly orphanSweep: InlineChatOrphanSweepScheduler
  private sessionBridge: InlineChatSessionBridge | null = null
  private sessionBridgeDb: InlineChatDatabaseClient | null = null
  private maintenance: InlineChatLifecycleMaintenance | null = null
  private maintenanceDb: InlineChatDatabaseClient | null = null
  private disposePromise: Promise<void> | null = null
  private disposed = false

  constructor(private readonly deps: InlineChatRuntimeStateDeps) {
    this.isSqliteAvailable = deps.isSqliteAvailable ?? defaultIsSqliteAvailable
    this.orphanSweep = new InlineChatOrphanSweepScheduler({
      isSqliteAvailable: this.isSqliteAvailable,
      peekOpenDatabase: () => this.peekOpenDatabase(),
      openDatabaseIfExists: () => this.openDatabaseIfExists(),
      ensureMaintenance: (db) => this.ensureMaintenance(db),
      getSameRuntimeHost: () => this.getSameRuntimeHost(),
      logger: deps.logger
    })
    this.dbLifecycle = new InlineChatDatabaseLifecycle({
      isSqliteAvailable: this.isSqliteAvailable,
      resolveDbPath: () => this.resolveDbPath(),
      dbWorkerClient: deps.dbWorkerClient,
      now: deps.now,
      onOpened: (opened) => {
        this.resetDatabaseScopedState()
        this.orphanSweep.scheduleWithDbIfHostReady(opened)
      },
      onDropped: () => {
        this.resetDatabaseScopedState()
      }
    })
    this.hostObserver = new InlineChatHostObserver({
      getHost: deps.getHost,
      subscribeHostChanged: deps.subscribeHostChanged,
      isHostInSameRuntime: (host) => this.isHostInSameRuntime(host),
      onLiveStateChanged: (sessionId, liveState) => {
        if (this.deps.eventBus.subscriberCount() > 0) {
          this.withExistingDb('emit thread live state event', (db) =>
            emitThreadLiveStateEventForSession({
              db,
              eventBus: this.deps.eventBus,
              sessionId,
              liveState,
              isStillCurrent: () =>
                !this.disposed &&
                (this.hostObserver.getLiveStateMap().get(sessionId) ?? 'idle') === liveState
            })
          )
        }
      },
      onPendingApproval: (sessionId, prompt) => {
        this.withExistingDb('register pending approval', (db) => {
          if (db && !this.disposed) {
            this.ensureMaintenance(db).onPendingApproval(sessionId, prompt)
          }
        })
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
    return resolveInlineChatDbPath(this.deps)
  }

  resolveDomainDbPath(): string | null {
    return resolveInlineChatDomainDbPath(this.deps)
  }

  isHostInSameRuntime(host: InlineChatObservedHost): boolean {
    return isInlineChatHostInSameRuntime(this.deps, host)
  }

  getSameRuntimeHost(): InlineChatObservedHost | null {
    return getInlineChatSameRuntimeHost(this.deps)
  }

  peekOpenDatabase(): InlineChatDatabaseClient | null {
    return this.dbLifecycle.peekOpen()
  }

  openDatabaseIfExists(): Promise<InlineChatDatabaseClient | null> {
    return this.dbLifecycle.openIfExists()
  }

  requireWritableDatabase(
    options: { createIfMissing?: boolean } = {}
  ): Promise<InlineChatDatabaseClient | null> {
    return this.dbLifecycle.requireWritable(options)
  }

  dropReplacedDatabase(): Promise<void> {
    return this.dbLifecycle.dropIfReplaced()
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

  ensureSessionBridge(db: InlineChatDatabaseClient): InlineChatSessionBridge {
    if (this.sessionBridge && this.sessionBridgeDb === db) {
      return this.sessionBridge
    }
    const domainDbPath = this.resolveDomainDbPath()
    this.sessionBridge = createInlineChatSessionBridge({
      db,
      runtime: this.deps.runtime,
      ensureHost: () => this.ensureHost(),
      getHost: () => this.getSameRuntimeHost(),
      isDisposed: () => this.disposed,
      deleteOrcaChat: this.deps.deleteOrcaChat,
      domainDbPath: domainDbPath ?? undefined,
      now: this.deps.now,
      logger: this.deps.logger
    })
    this.sessionBridgeDb = db
    return this.sessionBridge
  }

  ensureMaintenance(db: InlineChatDatabaseClient): InlineChatLifecycleMaintenance {
    if (this.maintenance && this.maintenanceDb === db) {
      return this.maintenance
    }
    this.maintenance?.dispose()
    const bridge = this.ensureSessionBridge(db)
    this.maintenance = createInlineChatLifecycleMaintenance({
      inlineChatDb: db,
      deleteSession: (sessionId, fence) => bridge.deleteSession(sessionId, fence),
      getHost: () => this.getSameRuntimeHost(),
      domainDbPath: this.resolveDomainDbPath(),
      orphanMinAgeMs: this.deps.orphanMinAgeMs,
      approvalTimeoutMs: this.deps.approvalTimeoutMs,
      now: this.deps.now,
      isPromptStillPending: (sessionId, prompt) =>
        this.hostObserver.isPromptStillPending(sessionId, prompt),
      logger: this.deps.logger
    })
    this.maintenanceDb = db
    return this.maintenance
  }

  scheduleOrphanSweepIfReady(host: InlineChatObservedHost | null): void {
    this.orphanSweep.scheduleIfReady(host)
  }

  metadataContext(): MetadataReadContext {
    return {
      host: this.getSameRuntimeHost(),
      getHost: () => this.getSameRuntimeHost(),
      openedStore: peekOpenedAgentSessionRecordStore(),
      domainDbPath: this.resolveDomainDbPath(),
      sqliteAvailable: this.isSqliteAvailable(),
      liveStates: this.hostObserver.getLiveStateMap(),
      captureLiveStateEpoch: (sessionId) => this.hostObserver.captureLiveStateEpoch(sessionId),
      isLiveStateEpochCurrent: (sessionId, epoch) =>
        this.hostObserver.isLiveStateEpochCurrent(sessionId, epoch),
      onFallbackLiveState: (sessionId, liveState, expectedEpoch) =>
        this.hostObserver.seedObservedLiveStateIfUnset(sessionId, liveState, expectedEpoch),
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
    const updatedAt = this.deps.now()
    this.withExistingDb('emit thread message count event', (db) =>
      emitThreadMessageCountEventForSession({
        db,
        eventBus: this.deps.eventBus,
        sessionId,
        ctx: this.metadataContext(),
        updatedAt
      })
    )
  }

  dispose(): Promise<void> {
    if (this.disposePromise) {
      return this.disposePromise
    }
    this.disposed = true
    this.orphanSweep.dispose()
    this.hostObserver.dispose()
    const maintenance = this.maintenance
    maintenance?.dispose()
    this.maintenance = this.sessionBridge = null
    this.maintenanceDb = this.sessionBridgeDb = null
    this.disposePromise = Promise.all([
      maintenance?.quiesce() ?? Promise.resolve(),
      this.dbLifecycle.dispose()
    ]).then(() => undefined)
    return this.disposePromise
  }

  private resetDatabaseScopedState(): void {
    this.sessionBridge = null
    this.sessionBridgeDb = null
    this.maintenance?.dispose()
    this.maintenance = null
    this.maintenanceDb = null
    this.orphanSweep.resetHost()
  }

  private withExistingDb(
    label: string,
    action: (db: InlineChatDatabaseClient | null) => unknown
  ): void {
    void this.openDatabaseIfExists()
      .then(action)
      .catch((error: unknown) => {
        this.deps.logger.warn(`[inline-chat] Failed to ${label}:`, error)
      })
  }
}
