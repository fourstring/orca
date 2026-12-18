import { journalDomainDatabasePath } from '../native-chat/agent-session-journal/database/journal-host-database'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import {
  getStructuredAgentSessionHost,
  onStructuredAgentSessionHostChanged
} from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { DeleteOrcaChatOptions } from '../native-chat/chat-deletion/orca-chat-delete'
import {
  DeleteAdmission,
  type AgentSessionInlineChatCommitGuard
} from '../runtime/agent-session/records/agent-session-record-forget'
import { lookupInlineChatThreadBySessionStrict } from './db-worker/inline-chat-db-client-interface'
import type { InlineChatDbOpenState } from './db-worker/inline-chat-db-worker-protocol'
import type { InlineChatThreadRecord } from './inline-chat-database-types'
import type { InlineChatDeleteHost, InlineChatDeletionDeps } from './inline-chat-session-deletion'
import { invalidateInlineChatProviderHandleIndex } from './inline-chat-provider-handle-index'

export type InlineChatSessionDeleteFence = DeleteOrcaChatOptions

type RollbackDeps = Pick<InlineChatDeletionDeps, 'db' | 'deleteSession' | 'logger'>
export type InlineChatRollbackContext = RollbackDeps & { domainDbPath?: string }

export {
  lookupInlineChatThreadBySessionStrict,
  safeReadInlineChatThreadBySession,
  type InlineChatThreadLookupResult
} from './db-worker/inline-chat-db-client-interface'

export function invalidateInlineChatBridgeIndex(
  domainDbPath: string | undefined,
  host?: StructuredAgentSessionHost
): void {
  const activeHost = host ?? getStructuredAgentSessionHost()
  const dir = activeHost?.deps.journalDatabase?.stateDirectory
  invalidateInlineChatProviderHandleIndex(domainDbPath ?? (dir && journalDomainDatabasePath(dir)))
}

/** Roll back a newly created Orca session ONLY when `inline-chats.db` confirms writability and absence inside the native lane. */
export async function rollbackNewlyCreatedSession(
  ctx: InlineChatRollbackContext,
  sessionId: string,
  host: StructuredAgentSessionHost,
  ownerLinkage?: InlineChatSessionLinkageReservation
): Promise<void> {
  const observer = observeInlineChatDeletion(sessionId, host, ownerLinkage)
  const { db, logger } = ctx
  const writable = () => db.isOpen() && !db.readOnly && !db.fileReplaced
  try {
    if (!observer.isValid()) {
      return
    }
    const lookup = await lookupInlineChatThreadBySessionStrict(db, sessionId)
    if (lookup.kind !== 'absent') {
      if (lookup.kind === 'unknown') {
        logger.warn(
          `[inline-chat] Preserving session ${sessionId} after write failure because thread persistence could not be verified:`,
          lookup.error
        )
      }
      return
    }
    let openState: InlineChatDbOpenState
    try {
      if (!writable()) {
        return
      }
      openState = await db.verifyWritable()
    } catch (verifyError) {
      logger.warn(
        `[inline-chat] Preserving session ${sessionId} after write failure because DB writability could not be verified:`,
        verifyError
      )
      return
    }
    const isLifetimeValid = (): boolean =>
      writable() &&
      !openState.readOnly &&
      db.openGeneration === openState.openGeneration &&
      getStructuredAgentSessionHost() === host &&
      !host.deps.store.readOnly
    const isStillEligibleSync = (): boolean =>
      observer.isValid() &&
      isLifetimeValid() &&
      !host.deps.store.isSessionUnreadable(sessionId) &&
      host.deps.store.getRecord(sessionId)?.purpose === 'inline-chat'
    const admitDelete = async (): Promise<boolean> => {
      if (!isStillEligibleSync()) {
        return false
      }
      try {
        const existing = await db.getThreadBySessionId(sessionId, {
          expectedOpenGeneration: openState.openGeneration,
          requireWritable: true
        })
        return existing === null && isStillEligibleSync()
      } catch {
        return false
      }
    }
    if (!(await admitDelete())) {
      return
    }
    try {
      const outcome = await ctx.deleteSession(sessionId, {
        expectedHost: host,
        inlineChatGuard: observer.guard(db, openState),
        isDisposed: () => !isLifetimeValid(),
        isStillEligibleSync,
        admitDelete,
        singleSessionOnly: true,
        purposePolicy: 'inline-chat-only'
      })
      if (outcome.outcome === 'refused' && outcome.reason !== 'not-found') {
        logger.warn(
          `[inline-chat] Rollback deleteOrcaChat refused for orphan session ${sessionId}: ${outcome.reason}`
        )
      }
    } catch (rollbackError) {
      logger.warn(`[inline-chat] Rollback deleteOrcaChat threw for ${sessionId}:`, rollbackError)
    }
  } finally {
    observer.release()
    invalidateInlineChatBridgeIndex(ctx.domainDbPath, host)
  }
}

/** Persist to `inline-chats.db` or roll back a newly created (non-replayed) Orca session on confirmed absence. */
export async function persistInlineChatOrRollback<T>(
  ctx: InlineChatRollbackContext,
  sessionId: string,
  host: StructuredAgentSessionHost,
  replayed: boolean,
  write: () => Promise<T>,
  ownerLinkage?: InlineChatSessionLinkageReservation
): Promise<T> {
  try {
    return await write()
  } catch (error) {
    if (!replayed) {
      await rollbackNewlyCreatedSession(ctx, sessionId, host, ownerLinkage)
    }
    throw error
  }
}

export type InlineChatSessionLinkageReservation = ReturnType<
  typeof markInlineChatSessionLinkageSync
>
export type InlineChatOrphanDeleteGuard = ReturnType<typeof observeInlineChatDeletion>

type PendingDelete = { fence: Int32Array; done: Promise<void> }
function revokeAdmissionFence(fence: Int32Array): number {
  const { open, revoked, committing, committingRevoked } = DeleteAdmission
  for (;;) {
    const prev = Atomics.compareExchange(fence, 0, open, revoked)
    if (prev !== committing) {
      return prev
    }
    if (Atomics.compareExchange(fence, 0, committing, committingRevoked) !== open) {
      return prev
    }
  }
}
type Linkages = {
  tokens: Set<symbol>
  fences: Set<PendingDelete>
  orphanDelete?: Promise<void>
}
const sessionLinkages = new Map<string, Linkages>()
export const inlineChatLinkageCount = () => sessionLinkages.size

function linkages(sessionId: string): Linkages {
  let entry = sessionLinkages.get(sessionId)
  if (!entry) {
    entry = { tokens: new Set(), fences: new Set() }
    sessionLinkages.set(sessionId, entry)
  }
  return entry
}

function evictIdle(sessionId: string, entry: Linkages): void {
  if (!entry.tokens.size && !entry.fences.size) {
    sessionLinkages.delete(sessionId)
  }
}

export function observeInlineChatDeletion(
  sessionId: string,
  host: InlineChatDeleteHost | null,
  owner?: InlineChatSessionLinkageReservation,
  signal?: AbortSignal
) {
  const entry = linkages(sessionId)
  const { tokens, fences } = entry
  const initialValid =
    ![...tokens].some((token) => token !== owner?.token) &&
    !(host && getStructuredAgentSessionHost() !== host) &&
    !signal?.aborted
  const admissionFence = new Int32Array(new SharedArrayBuffer(4))
  Atomics.store(admissionFence, 0, initialValid ? DeleteAdmission.open : DeleteAdmission.revoked)
  const { promise: done, resolve } = Promise.withResolvers<void>()
  const pending = { fence: admissionFence, done }
  fences.add(pending)
  const revoke = () => revokeAdmissionFence(admissionFence)
  signal?.addEventListener('abort', revoke, { once: true })
  const unsubscribe = onStructuredAgentSessionHostChanged(() => {
    if (host && getStructuredAgentSessionHost() !== host) {
      revoke()
    }
  })
  let invalidated: AbortSignal | undefined
  return {
    done,
    isValid: () => Atomics.load(admissionFence, 0) === DeleteAdmission.open,
    guard(
      db: { dbPath?: string; invalidationSignal?: AbortSignal },
      state: InlineChatDbOpenState,
      thread?: InlineChatThreadRecord
    ): AgentSessionInlineChatCommitGuard {
      invalidated = db.invalidationSignal
      if (invalidated?.aborted) {
        revoke()
      } else {
        invalidated?.addEventListener('abort', revoke, { once: true })
      }
      return {
        targetSessionId: sessionId,
        dbPath: db.dbPath ?? '',
        expectedDbCreatedAt: state.dbCreatedAt ?? 0,
        expectedFileIdentity: state.fileIdentity,
        admissionFence,
        mode: thread ? 'exact-thread' : 'absent',
        expectedThreadId: thread?.id,
        expectedAnchorId: thread?.anchorId
      }
    },
    release() {
      if (!fences.delete(pending)) {
        return
      }
      unsubscribe()
      signal?.removeEventListener('abort', revoke)
      invalidated?.removeEventListener('abort', revoke)
      revoke()
      if (entry.orphanDelete === done) {
        delete entry.orphanDelete
      }
      evictIdle(sessionId, entry)
      resolve()
    }
  }
}

export const isInlineChatSessionLinkageActive = (sessionId: string): boolean =>
  (sessionLinkages.get(sessionId)?.tokens.size ?? 0) > 0

/** Synchronously marks `sessionId` as linking and invalidates any concurrent orphan-delete guard. */
export function markInlineChatSessionLinkageSync(sessionId: string) {
  const entry = linkages(sessionId)
  const sealedDeletes = [...entry.fences].filter(({ fence }) => {
    const { committing, committed, committingRevoked } = DeleteAdmission
    const prev = revokeAdmissionFence(fence)
    return prev === committing || prev === committed || prev === committingRevoked
  })
  const token: symbol = Symbol(sessionId)
  entry.tokens.add(token)
  return {
    token,
    async ensureNotDeleted() {
      await Promise.all(sealedDeletes.map((pending) => pending.done))
      for (const { fence } of sealedDeletes) {
        const state = Atomics.load(fence, 0)
        if (state !== DeleteAdmission.revoked && state !== DeleteAdmission.aborted) {
          throw new Error('Inline chat session was deleted before thread linkage')
        }
      }
    },
    release: () => {
      if (entry.tokens.delete(token)) {
        evictIdle(sessionId, entry)
      }
    }
  } as const
}

/** Reserves `sessionId` for create/fork/branch/replay linkage after any active orphan-delete settles. */
export async function reserveInlineChatSessionLinkage(
  sessionId: string,
  checkAborted?: () => void
): Promise<InlineChatSessionLinkageReservation> {
  checkAborted?.()
  const active = sessionLinkages.get(sessionId)?.orphanDelete
  const reservation = markInlineChatSessionLinkageSync(sessionId)
  try {
    if (active) {
      await active
    }
    await reservation.ensureNotDeleted()
    checkAborted?.()
    return reservation
  } catch (error) {
    reservation.release()
    throw error
  }
}

/** Enters an exclusive orphan-delete guard for `sessionId`, returning `null` if linkage or deletion is active. */
export function beginInlineChatOrphanDeleteGuard(
  sessionId: string,
  host: InlineChatDeleteHost,
  signal?: AbortSignal
): InlineChatOrphanDeleteGuard | null {
  const entry = linkages(sessionId)
  if (entry.tokens.size || entry.orphanDelete) {
    return null
  }
  const observer = observeInlineChatDeletion(sessionId, host, undefined, signal)
  entry.orphanDelete = observer.done
  return observer
}
