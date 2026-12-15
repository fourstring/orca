import type { OrcaChatDeleteResult } from '../../shared/agent-session/chat-deletion/orca-chat-delete'
import type { InlineChatDeleteRefusedReason } from '../../shared/inline-chat/inline-chat-types'
import type { AgentSessionRecordStore } from '../runtime/agent-session/records/agent-session-record-store'
import type { InlineChatDatabaseClient } from './db-worker/inline-chat-db-client-interface'
import type { InlineChatDbOpenState } from './db-worker/inline-chat-db-worker-protocol'
import {
  InlineChatDatabaseReadOnlyError,
  InlineChatDatabaseReplacedError,
  type DeleteThreadResult,
  type InlineChatThreadRecord
} from './inline-chat-database-types'
import type {
  InlineChatBridgeDeleteAnchorResult,
  InlineChatBridgeDeleteThreadResult
} from './inline-chat-session-bridge-types'
import {
  observeInlineChatDeletion,
  type InlineChatSessionDeleteFence
} from './inline-chat-session-rollback'

export type InlineChatDeleteHost = {
  deps: {
    store: Pick<AgentSessionRecordStore, 'readOnly' | 'getRecord' | 'isSessionUnreadable'>
  }
}

export type InlineChatDeletionDeps = {
  db: InlineChatDatabaseClient
  deleteSession: (
    sessionId: string,
    fence?: InlineChatSessionDeleteFence
  ) => Promise<OrcaChatDeleteResult>
  getHost?: () => InlineChatDeleteHost | null
  resolveHost?: () => Promise<InlineChatDeleteHost | null>
  requireHost?: boolean
  isDisposed?: () => boolean
  invalidateIndex: () => void
  logger: Pick<Console, 'warn'>
}

async function assertDatabaseWritableForDelete(
  db: InlineChatDatabaseClient
): Promise<InlineChatDbOpenState> {
  if (!db.isOpen()) {
    throw new Error('InlineChatDatabase is closed')
  }
  if (db.fileReplaced) {
    throw new InlineChatDatabaseReplacedError()
  }
  return db.verifyWritable()
}

function isHostSessionAllowedForInlineDelete(
  host: InlineChatDeleteHost | null,
  requireHost: boolean,
  sessionId: string
): boolean {
  if (!host) {
    return !requireHost
  }
  if (host.deps.store.readOnly || host.deps.store.isSessionUnreadable(sessionId)) {
    return false
  }
  const record = host.deps.store.getRecord(sessionId)
  return record === null || record.purpose === 'inline-chat'
}

async function resolveExpectedDeleteHost(
  deps: InlineChatDeletionDeps
): Promise<InlineChatDeleteHost | null> {
  if (deps.resolveHost) {
    return deps.resolveHost()
  }
  return deps.getHost ? deps.getHost() : null
}

async function deleteThreadSessionFenced(
  deps: InlineChatDeletionDeps,
  thread: InlineChatThreadRecord,
  openState: InlineChatDbOpenState,
  expectedHost: InlineChatDeleteHost | null
): Promise<OrcaChatDeleteResult> {
  const observer = observeInlineChatDeletion(thread.sessionId, expectedHost)
  try {
    const requireHost = deps.requireHost === true
    const isCurrent = (): boolean =>
      deps.isDisposed?.() !== true &&
      deps.db.isOpen() &&
      !deps.db.readOnly &&
      !deps.db.fileReplaced &&
      deps.db.openGeneration === openState.openGeneration &&
      (!expectedHost ||
        ((!deps.getHost || deps.getHost() === expectedHost) && !expectedHost.deps.store.readOnly))
    const isLifetimeValid = () => observer.isValid() && isCurrent()
    const isStillEligibleSync = (): boolean =>
      isLifetimeValid() &&
      isHostSessionAllowedForInlineDelete(expectedHost, requireHost, thread.sessionId)
    if (!isStillEligibleSync()) {
      return { outcome: 'refused', reason: 'unavailable' }
    }
    let capturedDbError: unknown = null
    const admitDelete = async (): Promise<boolean> => {
      if (!isStillEligibleSync()) {
        return false
      }
      try {
        const verified = await deps.db.getThreadBySessionId(thread.sessionId, {
          expectedOpenGeneration: openState.openGeneration,
          requireWritable: true
        })
        return (
          isStillEligibleSync() &&
          verified !== null &&
          verified.id === thread.id &&
          verified.anchorId === thread.anchorId &&
          verified.sessionId === thread.sessionId
        )
      } catch (error) {
        if (
          error instanceof InlineChatDatabaseReplacedError ||
          error instanceof InlineChatDatabaseReadOnlyError
        ) {
          capturedDbError = error
        }
        return false
      }
    }
    const preAdmitted = await admitDelete()
    if (capturedDbError !== null) {
      throw capturedDbError
    }
    if (!preAdmitted) {
      return { outcome: 'refused', reason: 'unavailable' }
    }
    const result = await deps.deleteSession(thread.sessionId, {
      expectedHost: expectedHost ?? undefined,
      inlineChatGuard: observer.guard(deps.db, openState, thread),
      isDisposed: () => !isCurrent(),
      isStillEligibleSync,
      admitDelete,
      singleSessionOnly: true,
      purposePolicy: 'inline-chat-only'
    })
    if (capturedDbError !== null) {
      throw capturedDbError
    }
    return result
  } finally {
    observer.release()
  }
}

async function deleteAnchorSessionsSequentially(
  deps: InlineChatDeletionDeps,
  threads: readonly InlineChatThreadRecord[],
  openState: InlineChatDbOpenState,
  expectedHost: InlineChatDeleteHost | null,
  index = 0,
  deletedThreads: InlineChatThreadRecord[] = []
): Promise<{
  deletedThreads: InlineChatThreadRecord[]
  refusedReason: InlineChatDeleteRefusedReason | null
}> {
  if (index >= threads.length) {
    return { deletedThreads, refusedReason: null }
  }
  const thread = threads[index]!
  const outcome = await deleteThreadSessionFenced(deps, thread, openState, expectedHost)
  if (outcome.outcome === 'refused' && outcome.reason !== 'not-found') {
    return { deletedThreads, refusedReason: outcome.reason }
  }
  deletedThreads.push(thread)
  return deleteAnchorSessionsSequentially(
    deps,
    threads,
    openState,
    expectedHost,
    index + 1,
    deletedThreads
  )
}

/** Delete Orca session first under native-lane DB fencing; remove SQLite thread only if mapping still matches. */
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
  const openState = await assertDatabaseWritableForDelete(deps.db)
  const expectedHost = await resolveExpectedDeleteHost(deps)
  if (deps.requireHost && !expectedHost) {
    return { outcome: 'refused', reason: 'unavailable' }
  }
  const deleteResult = await deleteThreadSessionFenced(deps, thread, openState, expectedHost)
  if (deleteResult.outcome === 'refused' && deleteResult.reason !== 'not-found') {
    return { outcome: 'refused', reason: deleteResult.reason }
  }
  const deletedThread = await deps.db.deleteThread(
    thread.id,
    { anchorId: thread.anchorId, sessionId: thread.sessionId },
    { expectedOpenGeneration: openState.openGeneration }
  )
  deps.invalidateIndex()
  if (deletedThread.conflict === true) {
    return { outcome: 'refused', reason: 'unavailable' }
  }
  return {
    outcome: 'deleted',
    ...(deletedThread.anchorDeleted && deletedThread.anchorId
      ? { deletedAnchorId: deletedThread.anchorId }
      : {}),
    deletedThread
  }
}

/** Delete each captured thread's Orca session under native-lane fencing; preserve refused, changed, or concurrent threads. */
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
  const openState = await assertDatabaseWritableForDelete(deps.db)
  const generationFence = { expectedOpenGeneration: openState.openGeneration }
  const expectedHost = threads.length > 0 ? await resolveExpectedDeleteHost(deps) : null
  if (threads.length > 0 && deps.requireHost && !expectedHost) {
    return { outcome: 'refused', reason: 'unavailable', partiallyDeletedThreads: [] }
  }
  const { deletedThreads, refusedReason } = await deleteAnchorSessionsSequentially(
    deps,
    threads,
    openState,
    expectedHost
  )
  if (refusedReason !== null) {
    // Remove only threads whose Orca sessions were already deleted and still match their captured mapping.
    const partiallyDeletedThreads: DeleteThreadResult[] = []
    for (const thread of deletedThreads) {
      partiallyDeletedThreads.push(
        await deps.db.deleteThread(
          thread.id,
          { anchorId: thread.anchorId, sessionId: thread.sessionId },
          generationFence
        )
      )
    }
    if (deletedThreads.length > 0) {
      deps.invalidateIndex()
    }
    return { outcome: 'refused', reason: refusedReason, partiallyDeletedThreads }
  }
  const deletedAnchor = await deps.db.deleteAnchor(
    anchorId,
    deletedThreads.map(({ id, sessionId }) => ({ id, sessionId })),
    generationFence
  )
  if (!deletedAnchor.deleted && deletedAnchor.anchorFilePath !== null) {
    if (deletedAnchor.deletedThreadIds.length > 0) {
      deps.invalidateIndex()
    }
    const partiallyDeletedThreads: DeleteThreadResult[] = deletedAnchor.deletedSessionIds.map(
      (sessionId) => ({
        deleted: true,
        anchorId,
        sessionId,
        anchorDeleted: false,
        anchorFilePath: deletedAnchor.anchorFilePath,
        repoCommonDirKey: deletedAnchor.repoCommonDirKey,
        remoteKeys: deletedAnchor.remoteKeys
      })
    )
    return { outcome: 'refused', reason: 'unavailable', partiallyDeletedThreads }
  }
  deps.invalidateIndex()
  return {
    outcome: 'deleted',
    ...(deletedAnchor.deleted ? { deletedAnchorId: anchorId } : {}),
    deletedAnchor
  }
}

export {
  beginInlineChatOrphanDeleteGuard,
  isInlineChatSessionLinkageActive,
  markInlineChatSessionLinkageSync,
  reserveInlineChatSessionLinkage,
  type InlineChatOrphanDeleteGuard,
  type InlineChatSessionLinkageReservation
} from './inline-chat-session-rollback'
