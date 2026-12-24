import { settleStructuredLaunchFirstMessageFromJournal } from '@/lib/agent-session/launch/structured-agent-session-launch-input'
import type { AgentJournalCursor } from '../../../../../../../shared/agent-session/journal/agent-session-journal-identity'
import type { AgentJournalSubmission } from '../../../../../../../shared/agent-session/journal/agent-session-journal-types'
import {
  structuredAgentSessionReadCoversSend,
  structuredAgentSessionSettledSends
} from '../../../../../../../shared/agent-session/requests/structured-agent-session-send-settlement'
import type { RuntimeClientTarget } from '../../../../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import {
  createStructuredAgentSessionReservation,
  dispatchStructuredAgentSessionSend
} from './structured-agent-session-send-dispatch'
import { resetStructuredAgentSessionReadOwnersForTests } from '../read/structured-agent-session-read-owner-registry'
import {
  forgetStructuredAgentSessionFence,
  resetStructuredAgentSessionFencesForTests
} from './structured-agent-session-send-attempt'
import {
  checkGuardedSendReady,
  guardedRemainingBudgetMs,
  registerGuardedSend,
  resetGuardedStructuredAgentSessionSendsForTests,
  settleGuardedSendForOutcome,
  settleGuardedSendNotSent,
  type StructuredAgentSessionSendGuard
} from './structured-agent-session-guarded-send'
import {
  takeStructuredAgentSessionSendSlot,
  type StructuredAgentSessionCreateSend,
  type StructuredAgentSessionGuardedNotSentReason,
  type StructuredAgentSessionGuardedSend,
  type StructuredAgentSessionGuardedSendInput,
  type StructuredAgentSessionGuardedSendResult,
  type StructuredAgentSessionReservedSend,
  type StructuredAgentSessionSendGuardVerdict,
  type StructuredAgentSessionSendInput
} from './structured-agent-session-send-slot'
import {
  clearStructuredAgentSessionPendingSends,
  getStructuredAgentSessionPendingSends,
  publishStructuredAgentSessionSends,
  structuredAgentSessionsWithPendingSends
} from './structured-agent-session-pending-sends'
import {
  claimStructuredAgentSessionSendChain,
  clearStructuredAgentSessionSendChain,
  enqueueChainedSend,
  shouldChainStructuredAgentSessionSend
} from './structured-agent-session-upload-queue'
import {
  finish,
  handBack,
  pendingStructuredAgentSessionSendSettlement,
  reservations,
  resetStructuredAgentSessionUploadTeardownForTests,
  runtimes,
  settleRecorded,
  stopStructuredAgentSessionPendingSend,
  STRUCTURED_AGENT_SESSION_SEND_BUDGET_MS,
  type StructuredAgentSessionSent
} from './structured-agent-session-send-runtime'
// Bound live sends independently of ordinary in-memory input; only exact host facts reconcile it.

export { pendingStructuredAgentSessionSendSettlement, stopStructuredAgentSessionPendingSend }
export type {
  StructuredAgentSessionGuardedNotSentReason,
  StructuredAgentSessionGuardedSend,
  StructuredAgentSessionGuardedSendInput,
  StructuredAgentSessionGuardedSendResult,
  StructuredAgentSessionSendGuardVerdict
}
export const retryStructuredAgentSessionPendingSend = (clientMessageId: string): void =>
  reservations.get(clientMessageId)?.retry?.()
export const dismissStructuredAgentSessionPendingSend = (clientMessageId: string): void =>
  reservations.get(clientMessageId)?.stop('dismiss')

/** Reserve one chat send; chains behind any in-flight send in FIFO order, and returns null while a hold blocks sends. */
export function sendStructuredAgentSessionMessage(
  input: StructuredAgentSessionSendInput & { target: RuntimeClientTarget }
): StructuredAgentSessionSent | null {
  if (shouldChainStructuredAgentSessionSend(input)) {
    const reservation = createStructuredAgentSessionReservation(
      input.prepareAttachments ? { ...input, uploadState: 'uploading' } : input
    )
    if (reservation) {
      enqueueChainedSend(input, reservation, (controls) =>
        Object.assign(reservations.get(reservation.clientMessageId) ?? {}, controls)
      )
    }
    return reservation
  }
  const entry = takeStructuredAgentSessionSendSlot(input)
  if (!entry) {
    return null
  }
  input.onCreated?.(entry.clientMessageId)
  const sent = dispatchStructuredAgentSessionSend(entry, input.target)
  claimStructuredAgentSessionSendChain(input.sessionId, sent.outcome)
  return sent
}

function immediateGuardedNotSent(
  sessionId: string,
  reason: StructuredAgentSessionGuardedNotSentReason,
  guardReason?: string
): StructuredAgentSessionGuardedSend {
  return {
    clientMessageId: null,
    settlement: Promise.resolve({
      kind: 'not-delivered',
      proof: 'not-sent',
      sessionId,
      clientMessageId: null,
      reason,
      ...(guardReason !== undefined ? { guardReason } : {})
    }),
    cancelBeforeSend: () => false
  }
}

/** Queue or dispatch one caller-owned message with pre-send re-verification, pinning, and deterministic settlement. */
export function sendGuardedStructuredAgentSessionMessage(
  input: StructuredAgentSessionGuardedSendInput
): StructuredAgentSessionGuardedSend {
  if (input.text.trim().length === 0) {
    return immediateGuardedNotSent(input.sessionId, 'empty')
  }
  const guard: StructuredAgentSessionSendGuard = {
    ...(input.expectedEnvironmentRuntimeId !== undefined
      ? { expectedEnvironmentRuntimeId: input.expectedEnvironmentRuntimeId }
      : {}),
    ...(input.expectedEnvironmentPairingRevision !== undefined
      ? { expectedEnvironmentPairingRevision: input.expectedEnvironmentPairingRevision }
      : {}),
    expiresAt: input.expiresAt,
    verifyBeforeSend: input.verifyBeforeSend,
    ...(input.precheck ? { precheck: input.precheck } : {})
  }
  const entryRefusal = checkGuardedSendReady(guard, input.sessionId, input.target)
  if (entryRefusal) {
    return immediateGuardedNotSent(input.sessionId, entryRefusal.reason, entryRefusal.guardReason)
  }
  const { promise: settlement, resolve } =
    Promise.withResolvers<StructuredAgentSessionGuardedSendResult>()
  const slotInput: StructuredAgentSessionSendInput & { target: RuntimeClientTarget } = {
    sessionId: input.sessionId,
    target: input.target,
    text: input.text,
    callerKeepsText: true,
    ...(input.onCreated ? { onCreated: input.onCreated } : {})
  }
  if (shouldChainStructuredAgentSessionSend(slotInput)) {
    const reservation = createStructuredAgentSessionReservation(slotInput, false, {
      guard,
      resolve
    })
    if (!reservation) {
      return immediateGuardedNotSent(input.sessionId, 'held')
    }
    enqueueChainedSend(
      slotInput,
      reservation,
      (controls) => Object.assign(reservations.get(reservation.clientMessageId) ?? {}, controls),
      { preserveDeadline: true }
    )
    return {
      clientMessageId: reservation.clientMessageId,
      settlement,
      cancelBeforeSend: () =>
        stopStructuredAgentSessionPendingSend(input.sessionId, reservation.clientMessageId)
    }
  }
  const entry = takeStructuredAgentSessionSendSlot(slotInput)
  if (!entry) {
    return immediateGuardedNotSent(input.sessionId, 'held')
  }
  registerGuardedSend(entry.clientMessageId, input.sessionId, guard, resolve)
  input.onCreated?.(entry.clientMessageId)
  const budgetMs = guardedRemainingBudgetMs(guard, STRUCTURED_AGENT_SESSION_SEND_BUDGET_MS)
  if (budgetMs <= 0) {
    settleGuardedSendNotSent(entry.clientMessageId, input.sessionId, 'expired')
    handBack(entry, null)
    return { clientMessageId: entry.clientMessageId, settlement, cancelBeforeSend: () => false }
  }
  const sent = dispatchStructuredAgentSessionSend(entry, input.target, { budgetMs, guard })
  claimStructuredAgentSessionSendChain(input.sessionId, sent.outcome)
  return {
    clientMessageId: entry.clientMessageId,
    settlement,
    cancelBeforeSend: () =>
      stopStructuredAgentSessionPendingSend(input.sessionId, entry.clientMessageId)
  }
}

export type { StructuredAgentSessionCreateSend, StructuredAgentSessionReservedSend }

/** Reserve the launch prompt at click time so later typing cannot overtake it before chat creation. */
export const reserveStructuredAgentSessionSend = (
  input: StructuredAgentSessionSendInput
): StructuredAgentSessionReservedSend | null => createStructuredAgentSessionReservation(input, true)

export function settleStructuredAgentSessionSendsFromJournal(
  sessionId: string,
  submissions: readonly AgentJournalSubmission[],
  queuedMessageIds: readonly string[],
  cursor?: AgentJournalCursor | null
): void {
  const entries = getStructuredAgentSessionPendingSends(sessionId)
  let facts: ReturnType<typeof structuredAgentSessionSettledSends> | undefined
  const settled = () =>
    (facts ??= structuredAgentSessionSettledSends(submissions, queuedMessageIds))
  settleStructuredLaunchFirstMessageFromJournal(sessionId, () => settled().recorded, cursor)
  if (entries.length === 0) {
    return
  }
  const { cards, recorded } = settled()
  for (const entry of entries) {
    const submission = recorded.get(entry.clientMessageId)
    if (cards.has(entry.clientMessageId)) {
      finish(entry, 'recorded', undefined, 'queued', 'journal')
    } else if (
      entry.phase === 'recorded' &&
      structuredAgentSessionReadCoversSend(cursor, entry.recordedCursor)
    ) {
      finish(entry, 'recorded', undefined, entry.recordedDisposition, 'journal')
    } else if (submission) {
      settleRecorded(entry, submission, 'journal')
    }
  }
}

/** Stop returns unissued sends silently; issued requests settle from their answer without retry. */
export function stopStructuredAgentSessionSends(sessionId: string): void {
  for (const entry of getStructuredAgentSessionPendingSends(sessionId)) {
    stopStructuredAgentSessionPendingSend(sessionId, entry.clientMessageId)
  }
}

export function dropStructuredAgentSessionSends(sessionId: string): void {
  for (const entry of getStructuredAgentSessionPendingSends(sessionId)) {
    const runtime = runtimes.get(entry.clientMessageId)
    reservations.get(entry.clientMessageId)?.drop()
    if (runtime) {
      runtime.abort.abort()
      runtime.activity.settle(false)
      clearTimeout(runtime.deadline)
      runtimes.delete(entry.clientMessageId)
      settleGuardedSendForOutcome(entry, 'dropped')
      runtime.resolve({ outcome: 'dropped' })
    }
  }
  clearStructuredAgentSessionSendChain(sessionId)
  forgetStructuredAgentSessionFence(sessionId)
  clearStructuredAgentSessionPendingSends(sessionId)
}

export function resetStructuredAgentSessionSendsForTests(): void {
  resetStructuredAgentSessionUploadTeardownForTests()
  resetStructuredAgentSessionReadOwnersForTests()
  for (const sessionId of structuredAgentSessionsWithPendingSends()) {
    publishStructuredAgentSessionSends(sessionId, { holds: 0 })
    dropStructuredAgentSessionSends(sessionId)
  }
  resetGuardedStructuredAgentSessionSendsForTests()
  resetStructuredAgentSessionFencesForTests()
}
