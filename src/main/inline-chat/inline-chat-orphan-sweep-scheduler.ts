import type { OrcaChatDeleteResult } from '../../shared/agent-session/chat-deletion/orca-chat-delete'
import type { AgentSessionRecord } from '../../shared/agent-session/lifecycle/agent-session-record'
import type { AgentSessionForgetPurposePolicy } from '../runtime/agent-session/records/agent-session-record-forget'
import type { AgentSessionRecordStore } from '../runtime/agent-session/records/agent-session-record-store'
import type { InlineChatDatabaseClient } from './db-worker/inline-chat-db-client-interface'
import {
  InlineChatDatabaseReadOnlyError,
  InlineChatDatabaseReplacedError
} from './inline-chat-database-types'
import type { InlineChatObservedHost } from './inline-chat-host-observer'
import type { InlineChatLifecycleMaintenance } from './inline-chat-lifecycle-maintenance'

export const DEFAULT_INLINE_CHAT_ORPHAN_MIN_AGE_MS = 60_000

export type InlineChatMaintenanceDb = Pick<
  InlineChatDatabaseClient,
  | 'isOpen'
  | 'readOnly'
  | 'openGeneration'
  | 'fileReplaced'
  | 'refreshOpenState'
  | 'checkIntegrity'
  | 'getDbCreatedAt'
  | 'listAllThreadSessionIds'
  | 'getThreadBySessionId'
  | 'deleteThreadBySessionId'
>

export type InlineChatOrphanSweepHost = {
  deps: {
    store: Pick<
      AgentSessionRecordStore,
      'readOnly' | 'listRecords' | 'getRecord' | 'isSessionUnreadable'
    >
    hasOpenDispatch?: (
      record: Pick<AgentSessionRecord, 'sessionId' | 'location' | 'conversationCommand'>
    ) => boolean
  }
  agentRunning?: (sessionId: string) => boolean
  reads?: {
    agentRunning?: (sessionId: string) => boolean
    agentStarting?: (sessionId: string) => boolean
    startWindingDown?: (sessionId: string) => boolean
  }
  getSessionSubscriberCount?: (sessionId: string) => number
}

export type InlineChatOrphanDeleteFence = {
  expectedHost: InlineChatOrphanSweepHost
  isDisposed: () => boolean
  admitDelete?: () => boolean | Promise<boolean>
  isStillEligibleSync?: () => boolean
  singleSessionOnly?: boolean
  purposePolicy?: AgentSessionForgetPurposePolicy
}

export type InlineChatOrphanSweepSkipReason =
  | 'inline-db-closed'
  | 'inline-db-read-only'
  | 'inline-db-integrity-failed'
  | 'missing-db-created-at'
  | 'inline-db-read-failed'
  | 'host-uninstalled'
  | 'store-read-only'
  | 'disposed'

export type SweepOrphanedInlineChatSessionsDeps = {
  inlineChatDb: InlineChatMaintenanceDb
  deleteSession: (
    sessionId: string,
    fence?: InlineChatOrphanDeleteFence
  ) => Promise<OrcaChatDeleteResult>
  getHost?: () => InlineChatOrphanSweepHost | null
  isDisposed?: () => boolean
  isSessionActive?: (sessionId: string, record: AgentSessionRecord) => boolean
  minAgeMs?: number
  now?: () => number
  logger?: Pick<Console, 'warn'>
}

export type SweepOrphanedInlineChatSessionsResult = {
  sweptSessionIds: string[]
  skippedReason?: InlineChatOrphanSweepSkipReason
  inspectedCount: number
}

export function isInlineChatSessionActive(
  host: InlineChatOrphanSweepHost,
  record: AgentSessionRecord,
  isSessionActive?: (sessionId: string, record: AgentSessionRecord) => boolean
): boolean {
  if (
    record.lease.claimStatus !== 'released' ||
    record.lease.unreconciled ||
    record.lease.handoffStage !== null
  ) {
    return true
  }
  if (host.deps.hasOpenDispatch?.(record) === true) {
    return true
  }
  if (
    host.agentRunning?.(record.sessionId) === true ||
    host.reads?.agentRunning?.(record.sessionId) === true ||
    host.reads?.agentStarting?.(record.sessionId) === true ||
    host.reads?.startWindingDown?.(record.sessionId) === true
  ) {
    return true
  }
  if ((host.getSessionSubscriberCount?.(record.sessionId) ?? 0) > 0) {
    return true
  }
  return isSessionActive?.(record.sessionId, record) === true
}

export function isEligibleOrphanRecord(params: {
  record: AgentSessionRecord
  host: InlineChatOrphanSweepHost
  dbCreatedAt: number
  nowMs: number
  minAgeMs: number
  isSessionActive?: (sessionId: string, record: AgentSessionRecord) => boolean
}): boolean {
  const { record, host, dbCreatedAt, nowMs, minAgeMs, isSessionActive } = params
  if (record.purpose !== 'inline-chat' || host.deps.store.isSessionUnreadable(record.sessionId)) {
    return false
  }
  if (
    !Number.isSafeInteger(dbCreatedAt) ||
    dbCreatedAt <= 0 ||
    !Number.isFinite(record.createdAt) ||
    record.createdAt < dbCreatedAt
  ) {
    return false
  }
  if (nowMs - record.createdAt <= minAgeMs) {
    return false
  }
  return !isInlineChatSessionActive(host, record, isSessionActive)
}

export async function verifyOrphanCandidateAbsentAtomically(params: {
  inlineChatDb: InlineChatMaintenanceDb
  sessionId: string
  sweepOpenGeneration: string
  dbCreatedAt: number
  logger: Pick<Console, 'warn'>
}): Promise<'absent' | 'present' | 'abort' | 'skip'> {
  const { inlineChatDb, sessionId, sweepOpenGeneration, logger } = params
  try {
    const thread = await inlineChatDb.getThreadBySessionId(sessionId, {
      expectedOpenGeneration: sweepOpenGeneration,
      requireWritable: true
    })
    if (
      !inlineChatDb.isOpen() ||
      inlineChatDb.readOnly ||
      inlineChatDb.fileReplaced ||
      inlineChatDb.openGeneration !== sweepOpenGeneration
    ) {
      return 'abort'
    }
    return thread === null ? 'absent' : 'present'
  } catch (error) {
    if (
      error instanceof InlineChatDatabaseReplacedError ||
      error instanceof InlineChatDatabaseReadOnlyError
    ) {
      return 'abort'
    }
    logger.warn(
      `[inline-chat] Orphan sweep failed verifying inline_chat_threads for ${sessionId}; skipping:`,
      error
    )
    return 'skip'
  }
}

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
