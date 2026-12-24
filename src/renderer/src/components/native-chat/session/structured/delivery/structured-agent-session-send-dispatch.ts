import { agentSessionWriteNotDoneParts } from '../../../../../../../shared/agent-session/failures/agent-session-refusal-notice'
import { structuredAgentSessionSendBody } from '../../../../../../../shared/agent-session/requests/structured-agent-session-send-mutation'
import type { RuntimeClientTarget } from '../../../../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { attemptStructuredAgentSessionSend } from './structured-agent-session-send-attempt'
import {
  checkGuardedSendReady,
  guardedRemainingBudgetMs,
  hasGuardedStructuredAgentSessionSend,
  registerGuardedSend,
  settleGuardedSend,
  settleGuardedSendNotSent,
  type StructuredAgentSessionSendGuard
} from './structured-agent-session-guarded-send'
import {
  createStructuredAgentSessionCreateSend,
  takeStructuredAgentSessionSendSlot,
  type StructuredAgentSessionGuardedSendResult,
  type StructuredAgentSessionReservedSend,
  type StructuredAgentSessionSendInput
} from './structured-agent-session-send-slot'
import {
  findStructuredAgentSessionPendingSend,
  publishStructuredAgentSessionSends,
  updateStructuredAgentSessionPendingSend,
  type StructuredAgentSessionPendingSend
} from './structured-agent-session-pending-sends'
import {
  beginSend,
  finish,
  handBack,
  handBackRefused,
  reservations,
  retainUnconfirmed,
  runtimes,
  settleRecorded,
  STRUCTURED_AGENT_SESSION_SEND_BUDGET_MS,
  type StructuredAgentSessionSendSettlement,
  type StructuredAgentSessionSent
} from './structured-agent-session-send-runtime'
import { claimStructuredAgentSessionSendChain } from './structured-agent-session-upload-queue'

export type StructuredAgentSessionDispatchOptions = {
  budgetMs?: number
  guard?: StructuredAgentSessionSendGuard
}

async function attempt(
  entry: StructuredAgentSessionPendingSend,
  guard?: StructuredAgentSessionSendGuard
): Promise<void> {
  const runtime = runtimes.get(entry.clientMessageId)
  if (!runtime) {
    return
  }
  const outcome = await attemptStructuredAgentSessionSend({
    entry,
    target: runtime.target,
    reconcile: runtime.activity.settle,
    beforeIssue: () => {
      runtime.activity.issue()
      updateStructuredAgentSessionPendingSend(entry.sessionId, entry.clientMessageId, {
        issued: true
      })
    },
    abandoned: () =>
      runtime.abort.signal.aborted || runtimes.get(entry.clientMessageId) !== runtime,
    ...(guard ? { guard, signal: runtime.abort.signal } : {})
  })
  const current = findStructuredAgentSessionPendingSend(entry.sessionId, entry.clientMessageId)
  if (!outcome || !current) {
    return
  }
  if (outcome.kind === 'not-sent') {
    if (guard) {
      settleGuardedSendNotSent(
        current.clientMessageId,
        current.sessionId,
        outcome.guardReason ?? 'pre-send-failed',
        outcome.callerReason
      )
    }
    handBack(current, outcome.parts)
  } else if (outcome.kind === 'held') {
    if (guard || hasGuardedStructuredAgentSessionSend(current.clientMessageId)) {
      settleGuardedSend(current.clientMessageId, {
        kind: 'possibly-sent',
        sessionId: current.sessionId,
        clientMessageId: current.clientMessageId,
        reason: 'unconfirmed'
      })
      retainUnconfirmed(current)
    } else {
      // Its chat draws it from the shared host's held messages until the host records it.
      finish(current, 'recorded', undefined, 'dispatched')
    }
  } else if (outcome.evidence.kind === 'recorded') {
    settleRecorded(current, outcome.submission, 'reply', outcome.cursor)
  } else if (outcome.evidence.kind === 'not-recorded') {
    if (guard) {
      settleGuardedSend(current.clientMessageId, {
        kind: 'not-delivered',
        proof: 'not-recorded',
        sessionId: current.sessionId,
        clientMessageId: current.clientMessageId,
        failure: outcome.evidence.failure
      })
    }
    handBackRefused(current, outcome.evidence.failure)
  } else {
    if (guard) {
      settleGuardedSend(current.clientMessageId, {
        kind: 'possibly-sent',
        sessionId: current.sessionId,
        clientMessageId: current.clientMessageId,
        reason: 'unconfirmed'
      })
    }
    retainUnconfirmed(current)
  }
}

export function dispatchStructuredAgentSessionSend(
  entry: StructuredAgentSessionPendingSend,
  target: RuntimeClientTarget,
  options?: StructuredAgentSessionDispatchOptions
): StructuredAgentSessionSent {
  const sent = beginSend(entry, target, options?.budgetMs)
  void attempt(entry, options?.guard)
  return sent
}

export type GuardedReservationHandle = {
  guard: StructuredAgentSessionSendGuard
  resolve: (result: StructuredAgentSessionGuardedSendResult) => void
}

export function createStructuredAgentSessionReservation(
  input: StructuredAgentSessionSendInput,
  chain = false,
  guarded?: GuardedReservationHandle
): StructuredAgentSessionReservedSend | null {
  const entry = takeStructuredAgentSessionSendSlot(input)
  if (!entry) {
    return null
  }
  if (guarded) {
    registerGuardedSend(entry.clientMessageId, entry.sessionId, guarded.guard, guarded.resolve)
  }
  let sent = false
  let dispatching = false
  let settleReservation = (_settlement: StructuredAgentSessionSendSettlement): void => {}
  const settlement = new Promise<StructuredAgentSessionSendSettlement>((resolve) => {
    settleReservation = (result) => {
      reservations.delete(entry.clientMessageId)
      resolve(result)
    }
  })
  const outcome = settlement.then((result) => result.outcome)
  const predecessor = chain
    ? claimStructuredAgentSessionSendChain(entry.sessionId, outcome)
    : undefined
  const held = (): StructuredAgentSessionPendingSend | undefined =>
    sent ? undefined : findStructuredAgentSessionPendingSend(entry.sessionId, entry.clientMessageId)
  const timeoutMs = guarded
    ? Math.max(0, guarded.guard.expiresAt - Date.now())
    : STRUCTURED_AGENT_SESSION_SEND_BUDGET_MS
  const deadline = setTimeout(() => {
    const current = held()
    if (current) {
      if (guarded) {
        settleGuardedSendNotSent(current.clientMessageId, current.sessionId, 'expired')
      }
      handBack(current, ['unreachable', ...agentSessionWriteNotDoneParts('composer-send')])
      settleReservation({ outcome: 'returned' })
    }
  }, timeoutMs)
  const release = (): void => {
    reservations.get(entry.clientMessageId)?.cancel?.('drop')
    clearTimeout(deadline)
    if (held()) {
      if (guarded) {
        settleGuardedSendNotSent(entry.clientMessageId, entry.sessionId, 'dropped-before-send')
      }
      updateStructuredAgentSessionPendingSend(entry.sessionId, entry.clientMessageId, null)
      settleReservation({ outcome: 'dropped' })
    }
  }
  const failHeld = (notice: string | null, reason?: 'dismiss' | 'stop'): void => {
    const current = held()
    if (!current) {
      return
    }
    if (reason) {
      reservations.get(entry.clientMessageId)?.cancel?.(reason)
    }
    clearTimeout(deadline)
    if (guarded) {
      settleGuardedSendNotSent(current.clientMessageId, current.sessionId, 'stopped')
    }
    handBack(current, null)
    if (notice !== null) {
      publishStructuredAgentSessionSends(entry.sessionId, { notice })
    }
    settleReservation({ outcome: 'returned' })
  }
  reservations.set(entry.clientMessageId, {
    stop: (reason = 'stop') => failHeld(null, reason),
    drop: release,
    settlement
  })
  return {
    clientMessageId: entry.clientMessageId,
    fail: (notice) => failHeld(notice),
    outcome,
    settlement,
    active: () => held() !== undefined,
    legacy: () => clearTimeout(deadline),
    prepare: (next) => {
      const current = held()
      if (!current) {
        return false
      }
      updateStructuredAgentSessionPendingSend(current.sessionId, current.clientMessageId, {
        body: structuredAgentSessionSendBody(next.text, next.attachments ?? [], next.skills),
        previewUris: (next.attachments ?? []).map((image) => image.previewUri)
      })
      return true
    },
    send: (target) => {
      const current = held()
      if (!current || dispatching) {
        return null
      }
      clearTimeout(deadline)
      const dispatch = (pending: StructuredAgentSessionPendingSend) => {
        let dispatchOptions: StructuredAgentSessionDispatchOptions | undefined
        if (guarded) {
          const refusal = checkGuardedSendReady(guarded.guard, pending.sessionId, target)
          const budgetMs = guardedRemainingBudgetMs(
            guarded.guard,
            STRUCTURED_AGENT_SESSION_SEND_BUDGET_MS
          )
          if (refusal || budgetMs <= 0) {
            settleGuardedSendNotSent(
              pending.clientMessageId,
              pending.sessionId,
              refusal?.reason ?? 'expired',
              refusal?.guardReason
            )
            handBack(pending, null)
            settleReservation({ outcome: 'returned' })
            return null
          }
          dispatchOptions = { budgetMs, guard: guarded.guard }
        }
        sent = true
        reservations.delete(entry.clientMessageId)
        const sending = dispatchStructuredAgentSessionSend(pending, target, dispatchOptions)
        void sending.settlement.then(settleReservation)
        return sending
      }
      if (!predecessor) {
        return dispatch(current)
      }
      dispatching = true
      void predecessor.then(() => {
        const pending = held()
        if (pending) {
          dispatch(pending)
        }
      })
      return { clientMessageId: entry.clientMessageId, outcome, settlement }
    },
    create: (target) => {
      const current = held()
      if (!current) {
        return null
      }
      sent = true
      reservations.delete(entry.clientMessageId)
      clearTimeout(deadline)
      return createStructuredAgentSessionCreateSend(current, target, settleReservation)
    },
    release
  }
}
