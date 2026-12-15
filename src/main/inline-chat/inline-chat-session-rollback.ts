import type { OrcaChatDeleteResult } from '../../shared/agent-session/chat-deletion/orca-chat-delete'
import { journalDomainDatabasePath } from '../native-chat/agent-session-journal/database/journal-host-database'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import {
  getStructuredAgentSessionHost,
  onStructuredAgentSessionHostChanged
} from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { DeleteOrcaChatOptions } from '../native-chat/chat-deletion/orca-chat-delete'
import type { AgentSessionInlineChatCommitGuard } from '../runtime/agent-session/records/agent-session-record-forget'
import {
  lookupInlineChatThreadBySessionStrict,
  type InlineChatDatabaseClient
} from './db-worker/inline-chat-db-client-interface'
import type { InlineChatDbOpenState } from './db-worker/inline-chat-db-worker-protocol'
import type { InlineChatThreadRecord } from './inline-chat-database-types'
import type { InlineChatDeleteHost } from './inline-chat-session-deletion'
import { invalidateInlineChatProviderHandleIndex } from './inline-chat-provider-handle-index'

export type InlineChatSessionDeleteFence = DeleteOrcaChatOptions

export type InlineChatRollbackContext = {
  db: InlineChatDatabaseClient
  deleteSession: (
    sessionId: string,
    fence?: InlineChatSessionDeleteFence
  ) => Promise<OrcaChatDeleteResult>
  domainDbPath?: string
  logger: Pick<Console, 'warn'>
}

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
  const resolvedPath =
    domainDbPath ??
    (activeHost
      ? journalDomainDatabasePath(activeHost.deps.journalDatabase.stateDirectory)
      : undefined)
  invalidateInlineChatProviderHandleIndex(resolvedPath)
}

/** Roll back a newly created Orca session ONLY when `inline-chats.db` confirms writability and absence inside the native lane. */
export async function rollbackNewlyCreatedSession(
  ctx: InlineChatRollbackContext,
  sessionId: string,
  host: StructuredAgentSessionHost,
  ownerLinkage?: InlineChatSessionLinkageReservation
): Promise<void> {
  const observer = observeInlineChatDeletion(sessionId, host, ownerLinkage)
  try {
    if (!observer.isValid()) {
      return
    }
    const lookup = await lookupInlineChatThreadBySessionStrict(ctx.db, sessionId)
    if (lookup.kind !== 'absent') {
      if (lookup.kind === 'unknown') {
        ctx.logger.warn(
          `[inline-chat] Preserving session ${sessionId} after write failure because thread persistence could not be verified:`,
          lookup.error
        )
      }
      return
    }
    let openState: InlineChatDbOpenState
    try {
      if (!ctx.db.isOpen() || ctx.db.readOnly || ctx.db.fileReplaced) {
        return
      }
      openState = await ctx.db.verifyWritable()
      if (openState.readOnly || ctx.db.readOnly || ctx.db.fileReplaced) {
        return
      }
    } catch (verifyError) {
      ctx.logger.warn(
        `[inline-chat] Preserving session ${sessionId} after write failure because DB writability could not be verified:`,
        verifyError
      )
      return
    }
    const isLifetimeValid = (): boolean =>
      ctx.db.isOpen() &&
      !ctx.db.readOnly &&
      !ctx.db.fileReplaced &&
      ctx.db.openGeneration === openState.openGeneration &&
      getStructuredAgentSessionHost() === host &&
      !host.deps.store.readOnly &&
      observer.isValid()
    const isStillEligibleSync = (): boolean =>
      isLifetimeValid() &&
      !host.deps.store.isSessionUnreadable(sessionId) &&
      host.deps.store.getRecord(sessionId)?.purpose === 'inline-chat'
    const admitDelete = async (): Promise<boolean> => {
      if (!isStillEligibleSync()) {
        return false
      }
      try {
        const existing = await ctx.db.getThreadBySessionId(sessionId, {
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
        inlineChatGuard: observer.guard(ctx.db, openState),
        isDisposed: () => !isLifetimeValid(),
        isStillEligibleSync,
        admitDelete,
        singleSessionOnly: true,
        purposePolicy: 'inline-chat-only'
      })
      if (outcome.outcome === 'refused' && outcome.reason !== 'not-found') {
        ctx.logger.warn(
          `[inline-chat] Rollback deleteOrcaChat refused for orphan session ${sessionId}: ${outcome.reason}`
        )
      }
    } catch (rollbackError) {
      ctx.logger.warn(
        `[inline-chat] Rollback deleteOrcaChat threw for orphan session ${sessionId}:`,
        rollbackError
      )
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

export type InlineChatSessionLinkageReservation = { readonly token: symbol; release: () => void }
export type InlineChatOrphanDeleteGuard = ReturnType<typeof observeInlineChatDeletion>

type Linkages = {
  tokens: Set<symbol>
  observers: number
  generation: symbol
  fences: Set<Int32Array>
  orphanDelete?: Promise<void>
}
const sessionLinkages = new Map<string, Linkages>()
export const inlineChatLinkageCount = () => sessionLinkages.size

function linkages(sessionId: string): Linkages {
  let entry = sessionLinkages.get(sessionId)
  if (!entry) {
    entry = { tokens: new Set(), observers: 0, generation: Symbol(), fences: new Set() }
    sessionLinkages.set(sessionId, entry)
  }
  return entry
}

function evictIdle(sessionId: string, entry: Linkages): void {
  if (!entry.tokens.size && !entry.observers) {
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
  entry.observers++
  const { generation, tokens, fences } = entry
  const admissionFence = new Int32Array(new SharedArrayBuffer(4))
  Atomics.store(admissionFence, 0, 1)
  fences.add(admissionFence)
  const revoke = () => Atomics.store(admissionFence, 0, 0)
  const unsubscribe = onStructuredAgentSessionHostChanged(() => {
    if (host && getStructuredAgentSessionHost() !== host) {
      revoke()
    }
  })
  let invalidated: AbortSignal | undefined
  return {
    isValid: () =>
      entry.generation === generation &&
      Atomics.load(admissionFence, 0) === 1 &&
      ![...tokens].some((token) => token !== owner?.token),
    guard(
      db: { dbPath?: string; invalidationSignal?: AbortSignal },
      state: InlineChatDbOpenState,
      thread?: InlineChatThreadRecord
    ): AgentSessionInlineChatCommitGuard {
      invalidated = db.invalidationSignal
      for (const source of [signal, invalidated]) {
        if (source?.aborted) {
          revoke()
        } else {
          source?.addEventListener('abort', revoke, { once: true })
        }
      }
      return {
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
      if (!fences.delete(admissionFence)) {
        return
      }
      unsubscribe()
      signal?.removeEventListener('abort', revoke)
      invalidated?.removeEventListener('abort', revoke)
      revoke()
      entry.observers--
      evictIdle(sessionId, entry)
    }
  }
}

export const isInlineChatSessionLinkageActive = (sessionId: string): boolean =>
  (sessionLinkages.get(sessionId)?.tokens.size ?? 0) > 0

/** Synchronously marks `sessionId` as linking and invalidates any concurrent orphan-delete guard. */
export function markInlineChatSessionLinkageSync(
  sessionId: string
): InlineChatSessionLinkageReservation {
  const entry = linkages(sessionId)
  entry.generation = Symbol()
  for (const fence of entry.fences) {
    Atomics.store(fence, 0, 0)
  }
  const token = Symbol(sessionId)
  entry.tokens.add(token)
  return {
    token,
    release: () => {
      if (entry.tokens.delete(token)) {
        evictIdle(sessionId, entry)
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
  const active = sessionLinkages.get(sessionId)?.orphanDelete
  const reservation = markInlineChatSessionLinkageSync(sessionId)
  try {
    if (active) {
      await active
      checkAborted?.()
    }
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
  const { promise, resolve } = Promise.withResolvers<void>()
  entry.orphanDelete = promise
  return {
    ...observer,
    release: () => {
      if (entry.orphanDelete === promise) {
        delete entry.orphanDelete
      }
      observer.release()
      resolve()
    }
  }
}
