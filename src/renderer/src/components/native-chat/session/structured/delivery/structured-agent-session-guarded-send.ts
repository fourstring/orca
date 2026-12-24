import type { RuntimeClientTarget } from '../../../../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { RuntimeRpcCallError } from '@/runtime/rpc/calls/runtime-rpc-result'
import { ensureRuntimeEnvironmentCompatible } from '@/runtime/rpc/compatibility/runtime-compatibility-probe'
import { isRuntimeEnvironmentPairingChangedError } from '@/runtime/rpc/environment-revisions/runtime-environment-pairing-refresh'
import { sharedBotHostFor } from '@/runtime/hosts/shared-bot-hosts/shared-bot-host-catalog'
import { runtimeEnvironmentPairingId } from '@/runtime/hosts/teammate-views/teammate-view-environment'
import {
  structuredAgentSessionSendsHeld,
  type StructuredAgentSessionPendingSend
} from './structured-agent-session-pending-sends'
import type {
  StructuredAgentSessionSendDisposition,
  StructuredAgentSessionSendOutcome
} from './structured-agent-session-send-runtime'
import type {
  StructuredAgentSessionGuardedNotSentReason,
  StructuredAgentSessionGuardedSendInput,
  StructuredAgentSessionGuardedSendResult,
  StructuredAgentSessionSendGuardVerdict
} from './structured-agent-session-send-slot'

export type StructuredAgentSessionSendGuard = Pick<
  StructuredAgentSessionGuardedSendInput,
  | 'expectedEnvironmentRuntimeId'
  | 'expectedEnvironmentPairingRevision'
  | 'expiresAt'
  | 'verifyBeforeSend'
  | 'precheck'
>

export type GuardedSendRefusal = {
  reason: StructuredAgentSessionGuardedNotSentReason
  guardReason?: string
}

export type GuardedCallOptions = {
  skipCompatibilityCheck?: true
  expectedEnvironmentRuntimeId?: string
  expectedEnvironmentPairingRevision?: number
  signal?: AbortSignal
  beforeSend?: () => void
}

type GuardedSendState = {
  sessionId: string
  guard: StructuredAgentSessionSendGuard
  resolve: (result: StructuredAgentSessionGuardedSendResult) => void
}

const guardedSends = new Map<string, GuardedSendState>()
const RUNTIME_ENVIRONMENT_CHANGED = 'runtime_environment_changed'

export class GuardedPreSendAbortedError extends Error {
  readonly reason: StructuredAgentSessionGuardedNotSentReason | 'abandoned'
  readonly guardReason?: string

  constructor(
    reason: StructuredAgentSessionGuardedNotSentReason | 'abandoned',
    guardReason?: string
  ) {
    super(`Guarded structured agent session send aborted before outbound RPC: ${reason}`)
    this.name = 'GuardedPreSendAbortedError'
    this.reason = reason
    this.guardReason = guardReason
  }
}

/** A share or a view has no direct pairing to pin for a guarded send. */
export function guardedSendPairingId(
  target: Extract<RuntimeClientTarget, { kind: 'environment' }>
): string | null {
  return sharedBotHostFor(target) ? null : runtimeEnvironmentPairingId(target.environmentId)
}

export function checkGuardedSendReady(
  guard: StructuredAgentSessionSendGuard,
  sessionId: string,
  target: RuntimeClientTarget
): GuardedSendRefusal | null {
  if (target.kind === 'environment' && guardedSendPairingId(target) === null) {
    return { reason: 'unsupported-target' }
  }
  if (!Number.isFinite(guard.expiresAt) || Date.now() >= guard.expiresAt) {
    return { reason: 'expired' }
  }
  if (structuredAgentSessionSendsHeld(sessionId)) {
    return { reason: 'held' }
  }
  try {
    const verdict = guard.verifyBeforeSend()
    return verdict.ok
      ? null
      : {
          reason: 'ineligible',
          ...(verdict.reason !== undefined ? { guardReason: verdict.reason } : {})
        }
  } catch {
    return { reason: 'guard-error' }
  }
}

export function guardedEnvironmentPinOptions(
  target: RuntimeClientTarget,
  guard: StructuredAgentSessionSendGuard
): GuardedCallOptions {
  return {
    ...(target.kind === 'environment' ? { skipCompatibilityCheck: true as const } : {}),
    ...(guard.expectedEnvironmentRuntimeId !== undefined
      ? { expectedEnvironmentRuntimeId: guard.expectedEnvironmentRuntimeId }
      : {}),
    ...(guard.expectedEnvironmentPairingRevision !== undefined
      ? { expectedEnvironmentPairingRevision: guard.expectedEnvironmentPairingRevision }
      : {})
  }
}

export async function prepareGuardedSend(
  guard: StructuredAgentSessionSendGuard,
  sessionId: string,
  target: RuntimeClientTarget,
  abandoned: () => boolean,
  signal?: AbortSignal
): Promise<'ok' | 'abandoned' | GuardedSendRefusal> {
  if (abandoned()) {
    return 'abandoned'
  }
  const initial = checkGuardedSendReady(guard, sessionId, target)
  if (initial) {
    return initial
  }
  if (guard.precheck) {
    let verdict: StructuredAgentSessionSendGuardVerdict
    try {
      verdict = await guard.precheck(signal ?? new AbortController().signal)
    } catch {
      return abandoned() ? 'abandoned' : { reason: 'precheck-failed' }
    }
    if (abandoned()) {
      return 'abandoned'
    }
    if (!verdict.ok) {
      return {
        reason: 'precheck-failed',
        ...(verdict.reason !== undefined ? { guardReason: verdict.reason } : {})
      }
    }
    const afterPrecheck = checkGuardedSendReady(guard, sessionId, target)
    if (afterPrecheck) {
      return afterPrecheck
    }
  }
  if (target.kind !== 'environment') {
    return 'ok'
  }
  const status = await ensureRuntimeEnvironmentCompatible(target.environmentId, {
    ...(guard.expectedEnvironmentPairingRevision !== undefined
      ? { expectedEnvironmentPairingRevision: guard.expectedEnvironmentPairingRevision }
      : {}),
    ...(signal ? { admissionSignal: signal } : {})
  })
  if (abandoned()) {
    return 'abandoned'
  }
  if (
    guard.expectedEnvironmentRuntimeId !== undefined &&
    status?.runtimeId !== undefined &&
    status.runtimeId !== guard.expectedEnvironmentRuntimeId
  ) {
    return { reason: 'runtime-mismatch' }
  }
  return checkGuardedSendReady(guard, sessionId, target) ?? 'ok'
}

export function isPairingChangedBeforeForward(
  error: unknown,
  outboundDispatched: boolean
): boolean {
  return (
    (error instanceof RuntimeRpcCallError && error.code === RUNTIME_ENVIRONMENT_CHANGED) ||
    (!outboundDispatched && isRuntimeEnvironmentPairingChangedError(error))
  )
}

export function assertGuardedSendReady(
  guard: StructuredAgentSessionSendGuard,
  sessionId: string,
  target: RuntimeClientTarget,
  abandoned: () => boolean
): void {
  if (abandoned()) {
    throw new GuardedPreSendAbortedError('abandoned')
  }
  const refusal = checkGuardedSendReady(guard, sessionId, target)
  if (refusal) {
    throw new GuardedPreSendAbortedError(refusal.reason, refusal.guardReason)
  }
}

export function guardedRemainingBudgetMs(
  guard: StructuredAgentSessionSendGuard,
  maxBudgetMs: number
): number {
  return Math.min(maxBudgetMs, Math.max(0, guard.expiresAt - Date.now()))
}

export function registerGuardedSend(
  clientMessageId: string,
  sessionId: string,
  guard: StructuredAgentSessionSendGuard,
  resolve: (result: StructuredAgentSessionGuardedSendResult) => void
): void {
  guardedSends.set(clientMessageId, { sessionId, guard, resolve })
}

export const hasGuardedStructuredAgentSessionSend = (clientMessageId: string): boolean =>
  guardedSends.has(clientMessageId)

export function guardedTimeoutReason(clientMessageId: string): 'expired' | 'timeout' {
  const state = guardedSends.get(clientMessageId)
  return state && Date.now() >= state.guard.expiresAt ? 'expired' : 'timeout'
}

export function settleGuardedSend(
  clientMessageId: string,
  result: StructuredAgentSessionGuardedSendResult
): void {
  const state = guardedSends.get(clientMessageId)
  if (!state) {
    return
  }
  guardedSends.delete(clientMessageId)
  state.resolve(result)
}

export function settleGuardedSendNotSent(
  clientMessageId: string,
  sessionId: string,
  reason: StructuredAgentSessionGuardedNotSentReason,
  guardReason?: string
): void {
  settleGuardedSend(clientMessageId, {
    kind: 'not-delivered',
    proof: 'not-sent',
    sessionId,
    clientMessageId,
    reason,
    ...(guardReason !== undefined ? { guardReason } : {})
  })
}

export function settleGuardedSendForOutcome(
  entry: Pick<StructuredAgentSessionPendingSend, 'clientMessageId' | 'sessionId' | 'issued'>,
  outcome: StructuredAgentSessionSendOutcome,
  disposition?: StructuredAgentSessionSendDisposition,
  source: 'reply' | 'journal' = 'reply'
): void {
  if (outcome === 'recorded') {
    settleGuardedSend(entry.clientMessageId, {
      kind: 'recorded',
      sessionId: entry.sessionId,
      clientMessageId: entry.clientMessageId,
      source,
      disposition: disposition ?? 'dispatched'
    })
  } else if (outcome === 'unconfirmed') {
    settleGuardedSend(entry.clientMessageId, {
      kind: 'possibly-sent',
      sessionId: entry.sessionId,
      clientMessageId: entry.clientMessageId,
      reason: 'unconfirmed'
    })
  } else if (outcome === 'returned') {
    settleGuardedSendNotSent(entry.clientMessageId, entry.sessionId, 'pre-send-failed')
  } else if (entry.issued) {
    settleGuardedSend(entry.clientMessageId, {
      kind: 'possibly-sent',
      sessionId: entry.sessionId,
      clientMessageId: entry.clientMessageId,
      reason: 'dropped-after-send'
    })
  } else {
    settleGuardedSendNotSent(entry.clientMessageId, entry.sessionId, 'dropped-before-send')
  }
}

export function classifyGuardedPreSendError(
  error: unknown,
  outboundDispatched: boolean,
  abandoned: () => boolean
): 'abandoned' | 'pairing-changed' | GuardedSendRefusal | null {
  if (error instanceof GuardedPreSendAbortedError) {
    return error.reason === 'abandoned' || abandoned()
      ? 'abandoned'
      : {
          reason: error.reason,
          ...(error.guardReason !== undefined ? { guardReason: error.guardReason } : {})
        }
  }
  if (isPairingChangedBeforeForward(error, outboundDispatched)) {
    return 'pairing-changed'
  }
  return null
}

export function resetGuardedStructuredAgentSessionSendsForTests(): void {
  for (const [clientMessageId, state] of guardedSends) {
    settleGuardedSendNotSent(clientMessageId, state.sessionId, 'dropped-before-send')
  }
}
