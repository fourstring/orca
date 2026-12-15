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
  FORGOTTEN_CHAT_META_PREFIX,
  readForgottenChatTombstones,
  reconcileMissingInlineChatThreads,
  type InlineChatReconcileHost,
  type ReconcileMissingInlineChatThreadsDeps,
  type ReconcileMissingInlineChatThreadsResult
} from './inline-chat-missing-thread-reconciler'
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
