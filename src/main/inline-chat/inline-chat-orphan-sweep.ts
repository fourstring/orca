import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { InlineChatDbOpenState } from './db-worker/inline-chat-db-worker-protocol'
import {
  InlineChatDatabaseReadOnlyError,
  InlineChatDatabaseReplacedError
} from './inline-chat-database-types'
import {
  DEFAULT_INLINE_CHAT_ORPHAN_MIN_AGE_MS,
  isEligibleOrphanRecord,
  type InlineChatMaintenanceDb,
  type InlineChatOrphanDeleteFence,
  type InlineChatOrphanSweepHost,
  type InlineChatOrphanSweepSkipReason,
  type SweepOrphanedInlineChatSessionsDeps,
  type SweepOrphanedInlineChatSessionsResult
} from './inline-chat-orphan-sweep-scheduler'

export { DEFAULT_INLINE_CHAT_ORPHAN_MIN_AGE_MS }
export type {
  InlineChatMaintenanceDb,
  InlineChatOrphanDeleteFence,
  InlineChatOrphanSweepHost,
  InlineChatOrphanSweepSkipReason,
  SweepOrphanedInlineChatSessionsDeps,
  SweepOrphanedInlineChatSessionsResult
}

function runSequentially<T>(items: readonly T[], task: (item: T) => Promise<void>): Promise<void> {
  return items.reduce<Promise<void>>(
    (chain, item) => chain.then(() => task(item)),
    Promise.resolve()
  )
}

/**
 * Startup idle orphan sweep (Spec §5.1.3): fails closed unless inline-chats.db is open, writable,
 * intact, and has a valid `db_created_at` watermark on the exact same physical open generation,
 * and never deletes pre-watermark, fresh, live, or post-disposal/host-changed sessions.
 */
export async function sweepOrphanedInlineChatSessions(
  deps: SweepOrphanedInlineChatSessionsDeps
): Promise<SweepOrphanedInlineChatSessionsResult> {
  const logger = deps.logger ?? console
  const skip = (
    skippedReason: InlineChatOrphanSweepSkipReason
  ): SweepOrphanedInlineChatSessionsResult => ({
    sweptSessionIds: [],
    skippedReason,
    inspectedCount: 0
  })
  if (deps.isDisposed?.()) {
    return skip('disposed')
  }
  const { inlineChatDb } = deps
  if (!inlineChatDb.isOpen()) {
    return skip('inline-db-closed')
  }
  if (inlineChatDb.fileReplaced) {
    return skip('inline-db-read-failed')
  }
  let openState: InlineChatDbOpenState
  try {
    openState = await inlineChatDb.refreshOpenState()
  } catch (error) {
    if (error instanceof InlineChatDatabaseReadOnlyError) {
      return skip('inline-db-read-only')
    }
    logger.warn(
      '[inline-chat] Aborting orphan sweep because inline-chats.db state could not be verified:',
      error
    )
    return skip('inline-db-read-failed')
  }
  if (deps.isDisposed?.()) {
    return skip('disposed')
  }
  if (!inlineChatDb.isOpen()) {
    return skip('inline-db-closed')
  }
  if (inlineChatDb.fileReplaced) {
    return skip('inline-db-read-failed')
  }
  if (openState.readOnly || inlineChatDb.readOnly) {
    return skip('inline-db-read-only')
  }
  const sweepOpenGeneration = openState.openGeneration
  const generationFence = { expectedOpenGeneration: sweepOpenGeneration }
  const dbCreatedAt = openState.dbCreatedAt
  if (dbCreatedAt === null || !Number.isFinite(dbCreatedAt) || dbCreatedAt <= 0) {
    return skip('missing-db-created-at')
  }
  if (!(await inlineChatDb.checkIntegrity(generationFence))) {
    return skip('inline-db-integrity-failed')
  }
  if (deps.isDisposed?.()) {
    return skip('disposed')
  }
  if (
    !inlineChatDb.isOpen() ||
    inlineChatDb.readOnly ||
    inlineChatDb.fileReplaced ||
    inlineChatDb.openGeneration !== sweepOpenGeneration
  ) {
    return skip(inlineChatDb.readOnly ? 'inline-db-read-only' : 'inline-db-read-failed')
  }
  const getHost = deps.getHost ?? getStructuredAgentSessionHost
  const host = getHost()
  if (!host) {
    return skip('host-uninstalled')
  }
  const initialStore = host.deps.store
  if (initialStore.readOnly) {
    return skip('store-read-only')
  }

  let knownThreadSessionIds: Set<string>
  try {
    knownThreadSessionIds = new Set(await inlineChatDb.listAllThreadSessionIds(generationFence))
  } catch (error) {
    logger.warn(
      '[inline-chat] Aborting orphan sweep because inline_chat_threads could not be read:',
      error
    )
    return skip('inline-db-read-failed')
  }

  const isSweepFenceValid = (): InlineChatOrphanSweepHost | null => {
    if (
      deps.isDisposed?.() ||
      !inlineChatDb.isOpen() ||
      inlineChatDb.readOnly ||
      inlineChatDb.fileReplaced ||
      inlineChatDb.openGeneration !== sweepOpenGeneration
    ) {
      return null
    }
    const activeHost = getHost()
    return activeHost &&
      activeHost === host &&
      activeHost.deps.store === initialStore &&
      !activeHost.deps.store.readOnly
      ? activeHost
      : null
  }

  if (!isSweepFenceValid()) {
    return skip(
      deps.isDisposed?.()
        ? 'disposed'
        : !inlineChatDb.isOpen()
          ? 'inline-db-closed'
          : inlineChatDb.readOnly
            ? 'inline-db-read-only'
            : 'host-uninstalled'
    )
  }

  const now = deps.now ?? Date.now
  const minAgeMs = deps.minAgeMs ?? DEFAULT_INLINE_CHAT_ORPHAN_MIN_AGE_MS
  const initialNowMs = now()
  const inlineRecords = initialStore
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
    if (aborted || !isSweepFenceValid()) {
      aborted = true
      return
    }
    try {
      if (
        (await inlineChatDb.getThreadBySessionId(candidate.sessionId, generationFence)) !== null
      ) {
        return
      }
    } catch (error) {
      if (
        error instanceof InlineChatDatabaseReplacedError ||
        error instanceof InlineChatDatabaseReadOnlyError
      ) {
        aborted = true
        return
      }
      logger.warn(
        `[inline-chat] Orphan sweep failed re-checking inline_chat_threads for ${candidate.sessionId}; skipping:`,
        error
      )
      return
    }
    if (!isSweepFenceValid()) {
      aborted = true
      return
    }
    try {
      const liveState = await inlineChatDb.refreshOpenState(generationFence)
      if (liveState.readOnly || liveState.openGeneration !== sweepOpenGeneration) {
        aborted = true
        return
      }
    } catch {
      aborted = true
      return
    }
    // Re-verify disposal, exact host/store identity, DB generation/open/writability, and live record
    // synchronously after the final await before initiating deletion.
    const activeHost = isSweepFenceValid()
    if (!activeHost) {
      aborted = true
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
      const outcome = await deps.deleteSession(candidate.sessionId, {
        expectedHost: activeHost,
        isDisposed: () => isSweepFenceValid() === null
      })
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
