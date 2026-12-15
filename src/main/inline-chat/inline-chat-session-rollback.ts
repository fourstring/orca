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
  if (!db.isOpen()) {
    return { kind: 'unknown', error: new Error('InlineChatDatabase is closed') }
  }
  if (db.fileReplaced) {
    return { kind: 'unknown', error: new Error('InlineChatDatabase file was replaced') }
  }
  const retirementWaitMs = options.retirementWaitMs ?? ROLLBACK_RETIREMENT_WAIT_MS
  const readOnce = async (): Promise<InlineChatThreadLookupResult> => {
    const thread = await db.getThreadBySessionId(sessionId)
    if (db.fileReplaced) {
      return { kind: 'unknown', error: new Error('InlineChatDatabase file was replaced') }
    }
    return thread ? { kind: 'present', thread } : { kind: 'absent' }
  }
  if (db.isWorkerRetiring?.()) {
    const retired = (await db.waitForWorkerRetirement?.(retirementWaitMs)) ?? false
    if (!retired || !db.isOpen() || db.fileReplaced) {
      return {
        kind: 'unknown',
        error: new Error('InlineChatDatabase worker did not retire within rollback recovery budget')
      }
    }
    try {
      return await readOnce()
    } catch (error) {
      return { kind: 'unknown', error }
    }
  }
  try {
    return await readOnce()
  } catch (firstError) {
    if (!db.isOpen() || db.fileReplaced || !db.waitForWorkerRetirement) {
      return { kind: 'unknown', error: firstError }
    }
    const retired = await db.waitForWorkerRetirement(retirementWaitMs)
    if (!retired || !db.isOpen() || db.fileReplaced) {
      return { kind: 'unknown', error: firstError }
    }
    try {
      return await readOnce()
    } catch (retryError) {
      return { kind: 'unknown', error: retryError }
    }
  }
}

/** Roll back a newly created Orca session ONLY when `inline-chats.db` confirms writability and absence inside the native lane. */
export async function rollbackNewlyCreatedSession(
  ctx: InlineChatRollbackContext,
  sessionId: string,
  host: StructuredAgentSessionHost
): Promise<void> {
  const startEpoch = linkageEpochs.get(sessionId) ?? 0
  const startLinkageCount = activeLinkages.get(sessionId) ?? 0
  const lookup = await lookupInlineChatThreadBySessionStrict(ctx.db, sessionId)
  if (lookup.kind === 'present') {
    invalidateInlineChatBridgeIndex(ctx.domainDbPath, host)
    return
  }
  if (lookup.kind === 'unknown') {
    ctx.logger.warn(
      `[inline-chat] Preserving session ${sessionId} after write failure because thread persistence could not be verified:`,
      lookup.error
    )
    invalidateInlineChatBridgeIndex(ctx.domainDbPath, host)
    return
  }
  let rollbackOpenGeneration: string
  try {
    if (!ctx.db.isOpen() || ctx.db.readOnly || ctx.db.fileReplaced) {
      invalidateInlineChatBridgeIndex(ctx.domainDbPath, host)
      return
    }
    const openState = await ctx.db.verifyWritable()
    if (openState.readOnly || ctx.db.readOnly || ctx.db.fileReplaced) {
      invalidateInlineChatBridgeIndex(ctx.domainDbPath, host)
      return
    }
    rollbackOpenGeneration = openState.openGeneration
  } catch (verifyError) {
    ctx.logger.warn(
      `[inline-chat] Preserving session ${sessionId} after write failure because DB writability could not be verified:`,
      verifyError
    )
    invalidateInlineChatBridgeIndex(ctx.domainDbPath, host)
    return
  }
  const isLifetimeValid = (): boolean =>
    ctx.db.isOpen() &&
    !ctx.db.readOnly &&
    !ctx.db.fileReplaced &&
    ctx.db.openGeneration === rollbackOpenGeneration &&
    getStructuredAgentSessionHost() === host &&
    !host.deps.store.readOnly &&
    (linkageEpochs.get(sessionId) ?? 0) === startEpoch &&
    (activeLinkages.get(sessionId) ?? 0) <= startLinkageCount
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
    invalidateInlineChatBridgeIndex(ctx.domainDbPath, host)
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
  write: () => Promise<T>
): Promise<T> {
  try {
    return await write()
  } catch (error) {
    if (!replayed) {
      await rollbackNewlyCreatedSession(ctx, sessionId, host)
    }
    throw error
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
const linkageEpochs = new Map<string, number>()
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
  linkageEpochs.set(sessionId, (linkageEpochs.get(sessionId) ?? 0) + 1)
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
