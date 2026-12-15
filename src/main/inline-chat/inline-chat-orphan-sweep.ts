import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { InlineChatDbOpenState } from './db-worker/inline-chat-db-worker-protocol'
import { InlineChatDatabaseReadOnlyError } from './inline-chat-database-types'
import {
  DEFAULT_INLINE_CHAT_ORPHAN_MIN_AGE_MS,
  isEligibleOrphanRecord,
  verifyOrphanCandidateAbsentAtomically,
  type InlineChatMaintenanceDb,
  type InlineChatOrphanDeleteFence,
  type InlineChatOrphanSweepHost,
  type InlineChatOrphanSweepSkipReason,
  type SweepOrphanedInlineChatSessionsDeps,
  type SweepOrphanedInlineChatSessionsResult
} from './inline-chat-orphan-sweep-scheduler'
import {
  beginInlineChatOrphanDeleteGuard,
  isInlineChatSessionLinkageActive
} from './inline-chat-session-deletion'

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
 * and never deletes pre-watermark, fresh, live, linking, or post-disposal/host-changed sessions.
 */
export async function sweepOrphanedInlineChatSessions(
  deps: SweepOrphanedInlineChatSessionsDeps
): Promise<SweepOrphanedInlineChatSessionsResult> {
  const logger = deps.logger ?? console
  const disposed = () => deps.signal?.aborted || deps.isDisposed?.()
  const skip = (
    skippedReason: InlineChatOrphanSweepSkipReason
  ): SweepOrphanedInlineChatSessionsResult => ({
    sweptSessionIds: [],
    skippedReason,
    inspectedCount: 0
  })
  if (disposed()) {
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
  if (disposed()) {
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
  if (dbCreatedAt === null || !Number.isSafeInteger(dbCreatedAt) || dbCreatedAt <= 0) {
    return skip('missing-db-created-at')
  }
  if (!(await inlineChatDb.checkIntegrity(generationFence))) {
    return skip('inline-db-integrity-failed')
  }
  if (disposed()) {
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
      disposed() ||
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
      disposed()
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
      !isInlineChatSessionLinkageActive(record.sessionId) &&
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
    const sessionGuard = beginInlineChatOrphanDeleteGuard(candidate.sessionId, host, deps.signal)
    if (!sessionGuard) {
      return
    }
    try {
      const isCandidateEligibleSync = (): boolean => {
        if (aborted || !sessionGuard.isValid()) {
          return false
        }
        const activeHost = isSweepFenceValid()
        if (!activeHost) {
          return false
        }
        const freshRecord = activeHost.deps.store.getRecord(candidate.sessionId)
        return (
          freshRecord !== null &&
          freshRecord.createdAt === candidate.createdAt &&
          freshRecord.updatedAt === candidate.updatedAt &&
          isEligibleOrphanRecord({
            record: freshRecord,
            host: activeHost,
            dbCreatedAt,
            nowMs: now(),
            minAgeMs,
            isSessionActive: deps.isSessionActive
          })
        )
      }

      const admitOrphanDelete = async (): Promise<boolean> => {
        if (!isCandidateEligibleSync()) {
          return false
        }
        const check = await verifyOrphanCandidateAbsentAtomically({
          inlineChatDb,
          sessionId: candidate.sessionId,
          sweepOpenGeneration,
          dbCreatedAt,
          logger
        })
        if (check === 'abort') {
          aborted = true
          return false
        }
        return check === 'absent' && isCandidateEligibleSync()
      }

      if (!(await admitOrphanDelete())) {
        return
      }
      const activeHost = isSweepFenceValid()
      if (!activeHost || !isCandidateEligibleSync()) {
        if (!activeHost) {
          aborted = true
        }
        return
      }
      try {
        const outcome = await deps.deleteSession(candidate.sessionId, {
          expectedHost: activeHost,
          inlineChatGuard: sessionGuard.guard(inlineChatDb, openState),
          orphanGuard: {
            expectedCreatedAt: candidate.createdAt,
            expectedUpdatedAt: candidate.updatedAt,
            minCreatedAtExclusive: dbCreatedAt,
            maxLastUsedAtInclusive: now() - minAgeMs
          },
          isDisposed: () => aborted || isSweepFenceValid() === null,
          admitDelete: admitOrphanDelete,
          isStillEligibleSync: isCandidateEligibleSync,
          singleSessionOnly: true,
          purposePolicy: 'inline-chat-only'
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
    } finally {
      sessionGuard.release()
    }
  })

  return { sweptSessionIds, inspectedCount: inlineRecords.length }
}
