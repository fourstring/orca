import { journalDomainDatabasePath } from '../native-chat/agent-session-journal/database/journal-host-database'
import type { AgentSessionRecordStore } from '../runtime/agent-session/records/agent-session-record-store'
import { isSqliteAvailable } from '../sqlite/sqlite-availability'
import type { InlineChatDatabaseClient } from './db-worker/inline-chat-db-client-interface'
import { getSharedInlineChatDbWorkerClient } from './db-worker/inline-chat-db-worker-client'
import { FORGOTTEN_CHAT_META_PREFIX } from './db-worker/inline-chat-db-worker-protocol'
import { defaultInlineChatDomainDbPath } from './inline-chat-provider-handle-index'
import type { OrcaChatDeleteResult } from '../../shared/agent-session/chat-deletion/orca-chat-delete'
import type { AgentSessionRecord } from '../../shared/agent-session/lifecycle/agent-session-record'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import {
  createInlineChatApprovalWatchdog,
  InlineChatApprovalWatchdog
} from './inline-chat-approval-watchdog'
import {
  buildInlineChatWatchdogCancelEnvelope,
  buildInlineChatWatchdogCancelOperationId,
  DEFAULT_INLINE_CHAT_APPROVAL_TIMEOUT_MS,
  INLINE_CHAT_APPROVAL_WATCHDOG_CALLER,
  isTerminalWatchdogCancelRefusal,
  type InlineChatApprovalWatchdogDeps,
  type InlineChatApprovalWatchdogHost,
  type InlineChatPendingApprovalPrompt,
  type InlineChatWatchdogClock,
  type InlineChatWatchdogTimerHandle
} from './inline-chat-approval-watchdog-envelope'
import {
  DEFAULT_INLINE_CHAT_ORPHAN_MIN_AGE_MS,
  sweepOrphanedInlineChatSessions,
  type InlineChatMaintenanceDb,
  type InlineChatOrphanDeleteFence,
  type InlineChatOrphanSweepHost,
  type InlineChatOrphanSweepSkipReason,
  type SweepOrphanedInlineChatSessionsDeps,
  type SweepOrphanedInlineChatSessionsResult
} from './inline-chat-orphan-sweep'

export {
  buildInlineChatWatchdogCancelEnvelope,
  buildInlineChatWatchdogCancelOperationId,
  createInlineChatApprovalWatchdog,
  DEFAULT_INLINE_CHAT_APPROVAL_TIMEOUT_MS,
  DEFAULT_INLINE_CHAT_ORPHAN_MIN_AGE_MS,
  FORGOTTEN_CHAT_META_PREFIX,
  INLINE_CHAT_APPROVAL_WATCHDOG_CALLER,
  InlineChatApprovalWatchdog,
  isTerminalWatchdogCancelRefusal,
  readForgottenChatTombstones,
  reconcileMissingInlineChatThreads,
  sweepOrphanedInlineChatSessions
}
export type {
  InlineChatApprovalWatchdogDeps,
  InlineChatApprovalWatchdogHost,
  InlineChatMaintenanceDb,
  InlineChatOrphanSweepHost,
  InlineChatOrphanSweepSkipReason,
  InlineChatPendingApprovalPrompt,
  InlineChatReconcileHost,
  InlineChatWatchdogClock,
  InlineChatWatchdogTimerHandle,
  ReconcileMissingInlineChatThreadsDeps,
  ReconcileMissingInlineChatThreadsResult,
  SweepOrphanedInlineChatSessionsDeps,
  SweepOrphanedInlineChatSessionsResult
}

export type InlineChatLifecycleHost = InlineChatOrphanSweepHost &
  InlineChatReconcileHost &
  InlineChatApprovalWatchdogHost

export type InlineChatLifecycleMaintenanceDeps = {
  inlineChatDb: InlineChatMaintenanceDb
  deleteSession: (
    sessionId: string,
    fence?: InlineChatOrphanDeleteFence
  ) => Promise<OrcaChatDeleteResult>
  getHost?: () => InlineChatLifecycleHost | StructuredAgentSessionHost | null
  domainDbPath?: string | null
  isSessionActive?: (sessionId: string, record: AgentSessionRecord) => boolean
  orphanMinAgeMs?: number
  approvalTimeoutMs?: number
  clock?: Partial<InlineChatWatchdogClock>
  now?: () => number
  isPromptStillPending?: InlineChatApprovalWatchdogDeps['isPromptStillPending']
  onWatchdogCancelled?: InlineChatApprovalWatchdogDeps['onWatchdogCancelled']
  logger?: Pick<Console, 'warn'>
}

/** Coordinates startup orphan sweeping, read-time tombstone/store reconciliation, and the 15m approval watchdog. */
export class InlineChatLifecycleMaintenance {
  readonly watchdog: InlineChatApprovalWatchdog
  private activeSweep: Promise<SweepOrphanedInlineChatSessionsResult> | null = null
  private readonly lifetime = new AbortController()
  private disposed = false

  constructor(private readonly deps: InlineChatLifecycleMaintenanceDeps) {
    const getHost = deps.getHost ?? getStructuredAgentSessionHost
    const clock = deps.clock ?? (deps.now ? { now: deps.now } : undefined)
    this.watchdog = new InlineChatApprovalWatchdog({
      getHost,
      timeoutMs: deps.approvalTimeoutMs,
      clock,
      isPromptStillPending: deps.isPromptStillPending,
      onWatchdogCancelled: deps.onWatchdogCancelled,
      logger: deps.logger
    })
  }

  sweepOrphans(): Promise<SweepOrphanedInlineChatSessionsResult> {
    if (this.disposed) {
      return Promise.resolve({
        sweptSessionIds: [],
        skippedReason: 'disposed',
        inspectedCount: 0
      })
    }
    if (this.activeSweep) {
      return this.activeSweep
    }
    const run = sweepOrphanedInlineChatSessions({
      inlineChatDb: this.deps.inlineChatDb,
      deleteSession: this.deps.deleteSession,
      getHost: this.deps.getHost,
      isDisposed: () => this.disposed,
      signal: this.lifetime.signal,
      isSessionActive: this.deps.isSessionActive,
      minAgeMs: this.deps.orphanMinAgeMs,
      now: this.deps.now ?? this.deps.clock?.now,
      logger: this.deps.logger
    }).finally(() => {
      if (this.activeSweep === run) {
        this.activeSweep = null
      }
    })
    this.activeSweep = run
    return run
  }

  reconcileMissingThreads(
    sessionIds: readonly string[]
  ): Promise<ReconcileMissingInlineChatThreadsResult> {
    if (this.disposed) {
      return Promise.resolve({ prunedSessionIds: [], deletedAnchorIds: [] })
    }
    return reconcileMissingInlineChatThreads(
      {
        inlineChatDb: this.deps.inlineChatDb,
        getHost: this.deps.getHost,
        domainDbPath: this.deps.domainDbPath,
        logger: this.deps.logger
      },
      sessionIds
    )
  }

  onPendingApproval(sessionId: string, prompt: InlineChatPendingApprovalPrompt): void {
    this.watchdog.onPendingApproval(sessionId, prompt)
  }

  onApprovalCleared(sessionId: string): void {
    this.watchdog.onApprovalCleared(sessionId)
  }

  onSubscriberCountChanged(sessionId: string, subscriberCount: number): void {
    this.watchdog.onSubscriberCountChanged(sessionId, subscriberCount)
  }

  quiesce(): Promise<void> {
    return (this.activeSweep ?? Promise.resolve()).then(
      () => undefined,
      () => undefined
    )
  }

  dispose(): void {
    if (this.disposed) {
      return
    }
    this.disposed = true
    this.lifetime.abort()
    this.watchdog.dispose()
  }
}

export function createInlineChatLifecycleMaintenance(
  deps: InlineChatLifecycleMaintenanceDeps
): InlineChatLifecycleMaintenance {
  return new InlineChatLifecycleMaintenance(deps)
}

type InlineChatReconcileHost = {
  deps: {
    store: Pick<AgentSessionRecordStore, 'readOnly' | 'selectWritableRecord'>
    journalDatabase?: { stateDirectory: string }
  }
}

type ReconcileMissingInlineChatThreadsDeps = {
  inlineChatDb: Pick<InlineChatDatabaseClient, 'isOpen' | 'readOnly' | 'deleteThreadBySessionId'>
  getHost?: () => InlineChatReconcileHost | null
  domainDbPath?: string | null
  logger?: Pick<Console, 'warn'>
}

type ReconcileMissingInlineChatThreadsResult = {
  prunedSessionIds: string[]
  deletedAnchorIds: string[]
}

/** Reads Spec §5.1.3 explicit `journal.forgotten-chat:<sessionId>` tombstones without requiring an installed host. */
async function readForgottenChatTombstones(
  domainDbPath: string | null,
  sessionIds: readonly string[],
  logger: Pick<Console, 'warn'> = console
): Promise<Set<string>> {
  if (!domainDbPath || sessionIds.length === 0 || !isSqliteAvailable()) {
    return new Set<string>()
  }
  try {
    const result = await getSharedInlineChatDbWorkerClient().readDomainForgottenChatTombstones(
      domainDbPath,
      sessionIds
    )
    if (result.warning) {
      logger.warn(
        '[inline-chat] Failed to read forgotten-chat tombstones; failing closed:',
        result.warning
      )
    }
    return new Set(result.tombstones)
  } catch (error) {
    logger.warn('[inline-chat] Failed to read forgotten-chat tombstones; failing closed:', error)
    return new Set<string>()
  }
}

function resolveReconcileDomainDbPath(
  deps: ReconcileMissingInlineChatThreadsDeps,
  host: InlineChatReconcileHost | null
): string | null {
  if (deps.domainDbPath !== undefined) {
    return deps.domainDbPath
  }
  if (host?.deps.journalDatabase?.stateDirectory) {
    return journalDomainDatabasePath(host.deps.journalDatabase.stateDirectory)
  }
  return defaultInlineChatDomainDbPath()
}

/**
 * Read-time confirmed-missing thread reconciliation (Spec §5.1.3 P2-5): prunes a thread ONLY when
 * an explicit per-session tombstone exists OR a writable installed store confirms `'missing'`.
 */
async function reconcileMissingInlineChatThreads(
  deps: ReconcileMissingInlineChatThreadsDeps,
  sessionIds: readonly string[]
): Promise<ReconcileMissingInlineChatThreadsResult> {
  const { inlineChatDb } = deps
  if (!inlineChatDb.isOpen() || inlineChatDb.readOnly || sessionIds.length === 0) {
    return { prunedSessionIds: [], deletedAnchorIds: [] }
  }
  const uniqueSessionIds = [...new Set(sessionIds.filter((id) => id.length > 0))]
  if (uniqueSessionIds.length === 0) {
    return { prunedSessionIds: [], deletedAnchorIds: [] }
  }
  const host = (deps.getHost ?? getStructuredAgentSessionHost)()
  const writableStore = host && !host.deps.store.readOnly ? host.deps.store : null
  // When a writable host store is installed, its in-memory state distinguishes 'writable' / 'unreadable' / 'missing'
  // without opening agent-session-domain.db on every file open; otherwise fall back strictly to explicit tombstones.
  const tombstones =
    writableStore === null
      ? await readForgottenChatTombstones(
          resolveReconcileDomainDbPath(deps, host),
          uniqueSessionIds,
          deps.logger ?? console
        )
      : null

  const prunedSessionIds: string[] = []
  const deletedAnchorIds: string[] = []
  for (const sessionId of uniqueSessionIds) {
    if (!inlineChatDb.isOpen() || inlineChatDb.readOnly) {
      break
    }
    const confirmedMissing =
      writableStore !== null
        ? writableStore.selectWritableRecord(sessionId).kind === 'missing'
        : tombstones !== null && tombstones.has(sessionId)
    if (!confirmedMissing) {
      continue
    }
    const removed = await inlineChatDb.deleteThreadBySessionId(sessionId)
    if (removed.deleted) {
      prunedSessionIds.push(sessionId)
      if (removed.anchorDeleted && removed.anchorId) {
        deletedAnchorIds.push(removed.anchorId)
      }
    }
  }
  return { prunedSessionIds, deletedAnchorIds }
}
