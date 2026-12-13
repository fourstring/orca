import type { OrcaChatDeleteResult } from '../../shared/agent-session/chat-deletion/orca-chat-delete'
import type { InlineChatDeleteRefusedReason } from '../../shared/inline-chat/inline-chat-types'
import type { InlineChatDatabaseClient } from './db-worker/inline-chat-db-client-interface'
import {
  InlineChatDatabaseReplacedError,
  type DeleteThreadResult,
  type InlineChatThreadRecord
} from './inline-chat-database-types'
import type {
  InlineChatBridgeDeleteAnchorResult,
  InlineChatBridgeDeleteThreadResult
} from './inline-chat-session-bridge-types'

export type InlineChatDeletionDeps = {
  db: InlineChatDatabaseClient
  deleteSession: (sessionId: string) => Promise<OrcaChatDeleteResult>
  invalidateIndex: () => void
  logger: Pick<Console, 'warn'>
}

async function assertDatabaseWritableForDelete(db: InlineChatDatabaseClient): Promise<void> {
  if (!db.isOpen()) {
    throw new Error('InlineChatDatabase is closed')
  }
  if (db.fileReplaced) {
    throw new InlineChatDatabaseReplacedError()
  }
  await db.verifyWritable()
}

async function deleteAnchorSessionsSequentially(
  db: InlineChatDatabaseClient,
  threads: readonly InlineChatThreadRecord[],
  deleteSession: (sessionId: string) => Promise<OrcaChatDeleteResult>,
  index = 0,
  deletedThreads: InlineChatThreadRecord[] = []
): Promise<{
  deletedThreads: InlineChatThreadRecord[]
  refusedReason: InlineChatDeleteRefusedReason | null
}> {
  if (index >= threads.length) {
    return { deletedThreads, refusedReason: null }
  }
  if (index > 0) {
    await assertDatabaseWritableForDelete(db)
  }
  const thread = threads[index]
  const outcome = await deleteSession(thread.sessionId)
  if (outcome.outcome === 'refused' && outcome.reason !== 'not-found') {
    return { deletedThreads, refusedReason: outcome.reason }
  }
  deletedThreads.push(thread)
  return deleteAnchorSessionsSequentially(db, threads, deleteSession, index + 1, deletedThreads)
}

/** Delete Orca session first; proceed to SQLite thread/empty-anchor removal only on `deleted` or `not-found`. */
export async function deleteInlineChatThreadAcrossDbs(
  deps: InlineChatDeletionDeps,
  threadId: string
): Promise<InlineChatBridgeDeleteThreadResult> {
  await assertDatabaseWritableForDelete(deps.db)
  const thread = await deps.db.getThreadById(threadId)
  if (!thread) {
    return { outcome: 'deleted', deletedThread: null }
  }
  // Re-verify live writability after the read (which may have reopened an idle worker) before mutating Orca chat.
  await assertDatabaseWritableForDelete(deps.db)
  const deleteResult = await deps.deleteSession(thread.sessionId)
  if (deleteResult.outcome === 'refused' && deleteResult.reason !== 'not-found') {
    return { outcome: 'refused', reason: deleteResult.reason }
  }
  const deletedThread = await deps.db.deleteThread(threadId)
  deps.invalidateIndex()
  return {
    outcome: 'deleted',
    ...(deletedThread.anchorDeleted && deletedThread.anchorId
      ? { deletedAnchorId: deletedThread.anchorId }
      : {}),
    deletedThread
  }
}

/** Delete each thread's Orca session before removing the anchor; preserve refused threads and reconcile concurrent additions. */
export async function deleteInlineChatAnchorAcrossDbs(
  deps: InlineChatDeletionDeps,
  anchorId: string
): Promise<InlineChatBridgeDeleteAnchorResult> {
  await assertDatabaseWritableForDelete(deps.db)
  const anchor = await deps.db.getAnchorById(anchorId)
  if (!anchor) {
    return { outcome: 'deleted', deletedAnchor: null }
  }
  const threads = await deps.db.listThreadsForAnchor(anchorId)
  // Re-verify live writability after reads before deleting any Orca sessions.
  await assertDatabaseWritableForDelete(deps.db)
  const { deletedThreads, refusedReason } = await deleteAnchorSessionsSequentially(
    deps.db,
    threads,
    deps.deleteSession
  )
  if (refusedReason !== null) {
    // Remove only threads whose Orca sessions were already deleted so neither DB diverges.
    const partiallyDeletedThreads: DeleteThreadResult[] = []
    for (const thread of deletedThreads) {
      partiallyDeletedThreads.push(await deps.db.deleteThread(thread.id))
    }
    if (deletedThreads.length > 0) {
      deps.invalidateIndex()
    }
    return { outcome: 'refused', reason: refusedReason, partiallyDeletedThreads }
  }
  const deletedAnchor = await deps.db.deleteAnchor(anchorId)
  const preDeletedSessionIds = new Set(deletedThreads.map((thread) => thread.sessionId))
  const concurrentSessionIds = deletedAnchor.deletedSessionIds.filter(
    (sessionId) => !preDeletedSessionIds.has(sessionId)
  )
  if (concurrentSessionIds.length > 0) {
    const settled = await Promise.allSettled(
      concurrentSessionIds.map(async (sessionId) => {
        const result = await deps.deleteSession(sessionId)
        if (result.outcome === 'refused' && result.reason !== 'not-found') {
          deps.logger.warn(
            `[inline-chat] Failed to clean up concurrent session ${sessionId} after anchor delete: ${result.reason}`
          )
        }
      })
    )
    for (const [index, entry] of settled.entries()) {
      if (entry.status === 'rejected') {
        deps.logger.warn(
          `[inline-chat] Concurrent session cleanup threw for ${concurrentSessionIds[index]} after anchor delete:`,
          entry.reason
        )
      }
    }
  }
  deps.invalidateIndex()
  return {
    outcome: 'deleted',
    ...(deletedAnchor.deleted ? { deletedAnchorId: anchorId } : {}),
    deletedAnchor
  }
}

export type InlineChatSessionLinkageReservation = { release: () => void }

export type InlineChatOrphanDeleteGuard = {
  isValid: () => boolean
  release: () => void
}

type ActiveOrphanDeleteEntry = {
  linkageObserved: boolean
  done: Promise<void>
  resolveDone: () => void
}

const activeLinkages = new Map<string, number>()
const activeOrphanDeletes = new Map<string, ActiveOrphanDeleteEntry>()

export function isInlineChatSessionLinkageActive(sessionId: string): boolean {
  return (activeLinkages.get(sessionId) ?? 0) > 0
}

/** Synchronously marks `sessionId` as linking and invalidates any concurrent orphan-delete guard. */
export function markInlineChatSessionLinkageSync(
  sessionId: string
): InlineChatSessionLinkageReservation {
  const activeDelete = activeOrphanDeletes.get(sessionId)
  if (activeDelete) {
    activeDelete.linkageObserved = true
  }
  activeLinkages.set(sessionId, (activeLinkages.get(sessionId) ?? 0) + 1)
  let released = false
  return {
    release: () => {
      if (released) {
        return
      }
      released = true
      const next = (activeLinkages.get(sessionId) ?? 0) - 1
      if (next <= 0) {
        activeLinkages.delete(sessionId)
      } else {
        activeLinkages.set(sessionId, next)
      }
    }
  }
}

/** Reserves `sessionId` for create/fork/branch/replay linkage after any active orphan-delete settles. */
export async function reserveInlineChatSessionLinkage(
  sessionId: string,
  checkAborted?: () => void
): Promise<InlineChatSessionLinkageReservation> {
  checkAborted?.()
  while (true) {
    const activeDelete = activeOrphanDeletes.get(sessionId)
    if (!activeDelete) {
      break
    }
    activeDelete.linkageObserved = true
    await activeDelete.done
    checkAborted?.()
  }
  return markInlineChatSessionLinkageSync(sessionId)
}

/** Enters an exclusive orphan-delete guard for `sessionId`, returning `null` if linkage or deletion is active. */
export function beginInlineChatOrphanDeleteGuard(
  sessionId: string
): InlineChatOrphanDeleteGuard | null {
  if (isInlineChatSessionLinkageActive(sessionId) || activeOrphanDeletes.has(sessionId)) {
    return null
  }
  let resolveDone: () => void = () => {}
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve
  })
  const entry: ActiveOrphanDeleteEntry = { linkageObserved: false, done, resolveDone }
  activeOrphanDeletes.set(sessionId, entry)
  let released = false
  return {
    isValid: () =>
      !released && !entry.linkageObserved && !isInlineChatSessionLinkageActive(sessionId),
    release: () => {
      if (released) {
        return
      }
      released = true
      if (activeOrphanDeletes.get(sessionId) === entry) {
        activeOrphanDeletes.delete(sessionId)
      }
      entry.resolveDone()
    }
  }
}
