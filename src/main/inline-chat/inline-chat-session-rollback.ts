import type { OrcaChatDeleteResult } from '../../shared/agent-session/chat-deletion/orca-chat-delete'
import { journalDomainDatabasePath } from '../native-chat/agent-session-journal/database/journal-host-database'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { AgentSessionForgetPurposePolicy } from '../runtime/agent-session/records/agent-session-record-forget'
import type { InlineChatDatabaseClient } from './db-worker/inline-chat-db-client-interface'
import type { InlineChatThreadRecord } from './inline-chat-database-types'
import { invalidateInlineChatProviderHandleIndex } from './inline-chat-provider-handle-index'

export type InlineChatSessionDeleteFence = {
  expectedHost?: object
  isDisposed?: () => boolean
  admitDelete?: () => boolean | Promise<boolean>
  isStillEligibleSync?: () => boolean
  singleSessionOnly?: boolean
  purposePolicy?: AgentSessionForgetPurposePolicy
}

export type InlineChatRollbackContext = {
  db: InlineChatDatabaseClient
  deleteSession: (
    sessionId: string,
    fence?: InlineChatSessionDeleteFence
  ) => Promise<OrcaChatDeleteResult>
  domainDbPath?: string
  logger: Pick<Console, 'warn'>
}

export type InlineChatThreadLookupResult =
  | { kind: 'present'; thread: InlineChatThreadRecord }
  | { kind: 'absent' }
  | { kind: 'unknown'; error: unknown }

const ROLLBACK_RETIREMENT_WAIT_MS = 2_000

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

/** Best-effort lookup strictly for non-destructive hint cleanup; never use to authorize deletion. */
export async function safeReadInlineChatThreadBySession(
  db: InlineChatDatabaseClient,
  sessionId: string
): Promise<InlineChatThreadRecord | null> {
  try {
    return db.isOpen() ? await db.getThreadBySessionId(sessionId) : null
  } catch {
    return null
  }
}

/**
 * Strict 3-state lookup for rollback decisions: distinguishes present, confirmed absent, and unknown.
 * If the worker is retiring after an ambiguous fault (e.g. lost commit ack), waits boundedly for
 * retirement and re-reads through a healthy worker before deciding.
 */
export async function lookupInlineChatThreadBySessionStrict(
  db: InlineChatDatabaseClient,
  sessionId: string,
  options: { retirementWaitMs?: number } = {}
): Promise<InlineChatThreadLookupResult> {
  if (!db.isOpen() || db.fileReplaced) {
    return {
      kind: 'unknown',
      error: new Error(
        db.fileReplaced ? 'InlineChatDatabase file was replaced' : 'InlineChatDatabase is closed'
      )
    }
  }
  const retirementWaitMs = options.retirementWaitMs ?? ROLLBACK_RETIREMENT_WAIT_MS
  const readOnce = async (): Promise<InlineChatThreadLookupResult> => {
    const thread = await db.getThreadBySessionId(sessionId)
    if (db.fileReplaced) {
      return { kind: 'unknown', error: new Error('InlineChatDatabase file was replaced') }
    }
    return thread ? { kind: 'present', thread } : { kind: 'absent' }
  }
  const waitAndRead = async (fallbackError: unknown): Promise<InlineChatThreadLookupResult> => {
    const retired = (await db.waitForWorkerRetirement?.(retirementWaitMs)) ?? false
    if (!retired || !db.isOpen() || db.fileReplaced) {
      return { kind: 'unknown', error: fallbackError }
    }
    try {
      return await readOnce()
    } catch (error) {
      return { kind: 'unknown', error }
    }
  }
  if (db.isWorkerRetiring?.()) {
    return waitAndRead(
      new Error('InlineChatDatabase worker did not retire within rollback recovery budget')
    )
  }
  try {
    return await readOnce()
  } catch (firstError) {
    return !db.isOpen() || db.fileReplaced || !db.waitForWorkerRetirement
      ? { kind: 'unknown', error: firstError }
      : waitAndRead(firstError)
  }
}

/** Roll back a newly created Orca session ONLY when `inline-chats.db` confirms writability and absence inside the native lane. */
export async function rollbackNewlyCreatedSession(
  ctx: InlineChatRollbackContext,
  sessionId: string,
  host: StructuredAgentSessionHost,
  ownerLinkage?: InlineChatSessionLinkageReservation
): Promise<void> {
  const startEpoch = linkageEpochs.get(sessionId) ?? 0
  const hasCompetingLinkage = (): boolean => {
    const tokens = activeLinkageTokens.get(sessionId)
    return tokens && tokens.size > 0
      ? ownerLinkage
        ? [...tokens].some((t) => t !== ownerLinkage.token)
        : tokens.size > 1
      : false
  }
  try {
    if (hasCompetingLinkage()) {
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
    let rollbackOpenGeneration: string
    try {
      if (!ctx.db.isOpen() || ctx.db.readOnly || ctx.db.fileReplaced) {
        return
      }
      const openState = await ctx.db.verifyWritable()
      if (openState.readOnly || ctx.db.readOnly || ctx.db.fileReplaced) {
        return
      }
      rollbackOpenGeneration = openState.openGeneration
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
      ctx.db.openGeneration === rollbackOpenGeneration &&
      getStructuredAgentSessionHost() === host &&
      !host.deps.store.readOnly &&
      !hasCompetingLinkage() &&
      (linkageEpochs.get(sessionId) ?? 0) === startEpoch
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
          expectedOpenGeneration: rollbackOpenGeneration,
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
export type InlineChatOrphanDeleteGuard = { isValid: () => boolean; release: () => void }

const activeLinkageTokens = new Map<string, Set<symbol>>()
const linkageEpochs = new Map<string, number>()
const activeOrphanDeletes = new Map<
  string,
  { linkageObserved: boolean; done: Promise<void>; resolveDone: () => void }
>()

export const isInlineChatSessionLinkageActive = (sessionId: string): boolean =>
  (activeLinkageTokens.get(sessionId)?.size ?? 0) > 0

/** Synchronously marks `sessionId` as linking and invalidates any concurrent orphan-delete guard. */
export function markInlineChatSessionLinkageSync(
  sessionId: string
): InlineChatSessionLinkageReservation {
  const activeDelete = activeOrphanDeletes.get(sessionId)
  if (activeDelete) {
    activeDelete.linkageObserved = true
  }
  linkageEpochs.set(sessionId, (linkageEpochs.get(sessionId) ?? 0) + 1)
  const token = Symbol(sessionId)
  const tokens = activeLinkageTokens.get(sessionId) ?? new Set<symbol>()
  tokens.add(token)
  activeLinkageTokens.set(sessionId, tokens)
  let released = false
  return {
    token,
    release: () => {
      if (released) {
        return
      }
      released = true
      const current = activeLinkageTokens.get(sessionId)
      current?.delete(token)
      if (current?.size === 0) {
        activeLinkageTokens.delete(sessionId)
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
  let resolveDone = () => {}
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve
  })
  const entry = { linkageObserved: false, done, resolveDone }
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
