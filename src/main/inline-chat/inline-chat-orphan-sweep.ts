import type { OrcaChatDeleteResult } from '../../shared/agent-session/chat-deletion/orca-chat-delete'
import type { AgentSessionRecord } from '../../shared/agent-session/lifecycle/agent-session-record'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { AgentSessionRecordStore } from '../runtime/agent-session/records/agent-session-record-store'
import type { InlineChatDatabaseClient } from './db-worker/inline-chat-db-client-interface'

export const DEFAULT_INLINE_CHAT_ORPHAN_MIN_AGE_MS = 60_000

export type InlineChatMaintenanceDb = Pick<
  InlineChatDatabaseClient,
  | 'isOpen'
  | 'readOnly'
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
  deleteSession: (sessionId: string) => Promise<OrcaChatDeleteResult>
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

function isInlineChatSessionActive(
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

function isEligibleOrphanRecord(params: {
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
  if (!Number.isFinite(record.createdAt) || record.createdAt < dbCreatedAt) {
    return false
  }
  if (nowMs - record.createdAt <= minAgeMs) {
    return false
  }
  return !isInlineChatSessionActive(host, record, isSessionActive)
}

function runSequentially<T>(items: readonly T[], task: (item: T) => Promise<void>): Promise<void> {
  return items.reduce<Promise<void>>(
    (chain, item) => chain.then(() => task(item)),
    Promise.resolve()
  )
}

/**
 * Startup idle orphan sweep (Spec §5.1.3): fails closed unless inline-chats.db is open, writable,
 * intact, and has a valid `db_created_at` watermark, and never deletes pre-watermark, fresh, or live sessions.
 */
export async function sweepOrphanedInlineChatSessions(
  deps: SweepOrphanedInlineChatSessionsDeps
): Promise<SweepOrphanedInlineChatSessionsResult> {
  if (deps.isDisposed?.()) {
    return { sweptSessionIds: [], skippedReason: 'disposed', inspectedCount: 0 }
  }
  const { inlineChatDb } = deps
  if (!inlineChatDb.isOpen()) {
    return { sweptSessionIds: [], skippedReason: 'inline-db-closed', inspectedCount: 0 }
  }
  if (inlineChatDb.readOnly) {
    return { sweptSessionIds: [], skippedReason: 'inline-db-read-only', inspectedCount: 0 }
  }
  if (!(await inlineChatDb.checkIntegrity())) {
    return { sweptSessionIds: [], skippedReason: 'inline-db-integrity-failed', inspectedCount: 0 }
  }
  const dbCreatedAt = await inlineChatDb.getDbCreatedAt()
  if (dbCreatedAt === null || !Number.isFinite(dbCreatedAt) || dbCreatedAt <= 0) {
    return { sweptSessionIds: [], skippedReason: 'missing-db-created-at', inspectedCount: 0 }
  }
  const getHost = deps.getHost ?? getStructuredAgentSessionHost
  const host = getHost()
  if (!host) {
    return { sweptSessionIds: [], skippedReason: 'host-uninstalled', inspectedCount: 0 }
  }
  if (host.deps.store.readOnly) {
    return { sweptSessionIds: [], skippedReason: 'store-read-only', inspectedCount: 0 }
  }

  let knownThreadSessionIds: Set<string>
  try {
    knownThreadSessionIds = new Set(await inlineChatDb.listAllThreadSessionIds())
  } catch (error) {
    ;(deps.logger ?? console).warn(
      '[inline-chat] Aborting orphan sweep because inline_chat_threads could not be read:',
      error
    )
    return { sweptSessionIds: [], skippedReason: 'inline-db-read-failed', inspectedCount: 0 }
  }

  const now = deps.now ?? Date.now
  const minAgeMs = deps.minAgeMs ?? DEFAULT_INLINE_CHAT_ORPHAN_MIN_AGE_MS
  const logger = deps.logger ?? console
  const initialNowMs = now()
  const inlineRecords = host.deps.store
    .listRecords()
    .filter((record) => record.purpose === 'inline-chat')
  const candidates = inlineRecords.filter(
    (record) =>
      !knownThreadSessionIds.has(record.sessionId) &&
      isEligibleOrphanRecord({
        record,
        host,
        dbCreatedAt,
        nowMs: initialNowMs,
        minAgeMs,
        isSessionActive: deps.isSessionActive
      })
  )

  const sweptSessionIds: string[] = []
  let aborted = false
  await runSequentially(candidates, async (candidate) => {
    // Re-verify disposal, host identity, DB state, and live record right before deleting to eliminate TOCTOU races.
    if (aborted || deps.isDisposed?.()) {
      aborted = true
      return
    }
    const activeHost = getHost()
    if (
      !activeHost ||
      activeHost !== host ||
      activeHost.deps.store.readOnly ||
      !inlineChatDb.isOpen() ||
      inlineChatDb.readOnly
    ) {
      aborted = true
      return
    }
    try {
      if ((await inlineChatDb.getThreadBySessionId(candidate.sessionId)) !== null) {
        return
      }
    } catch (error) {
      logger.warn(
        `[inline-chat] Orphan sweep failed re-checking inline_chat_threads for ${candidate.sessionId}; skipping:`,
        error
      )
      return
    }
    const freshRecord = activeHost.deps.store.getRecord(candidate.sessionId)
    if (
      !freshRecord ||
      !isEligibleOrphanRecord({
        record: freshRecord,
        host: activeHost,
        dbCreatedAt,
        nowMs: now(),
        minAgeMs,
        isSessionActive: deps.isSessionActive
      })
    ) {
      return
    }
    try {
      const outcome = await deps.deleteSession(candidate.sessionId)
      if (outcome.outcome === 'deleted') {
        sweptSessionIds.push(candidate.sessionId)
      } else if (outcome.reason !== 'not-found') {
        logger.warn(
          `[inline-chat] Orphan sweep delete refused for session ${candidate.sessionId}: ${outcome.reason}`
        )
      }
    } catch (error) {
      logger.warn(
        `[inline-chat] Orphan sweep delete threw for session ${candidate.sessionId}:`,
        error
      )
    }
  })

  return { sweptSessionIds, inspectedCount: inlineRecords.length }
}
