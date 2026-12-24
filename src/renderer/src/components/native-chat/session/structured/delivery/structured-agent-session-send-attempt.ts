import type { AgentJournalCursor } from '../../../../../../../shared/agent-session/journal/agent-session-journal-identity'
import type { AgentJournalSubmission } from '../../../../../../../shared/agent-session/journal/agent-session-journal-types'
import type {
  AgentSessionHistoryResult,
  AgentSessionMutationResult,
  AgentSessionSendResult
} from '../../../../../../../shared/agent-session/agent-session-wire'
import {
  AGENT_SESSION_MESSAGE_TOO_LARGE_PARTS,
  agentSessionWriteNoticeParts,
  agentSessionWriteNotDoneParts
} from '../../../../../../../shared/agent-session/failures/agent-session-refusal-notice'
import type { AgentSessionWriteNoticePart } from '../../../../../../../shared/agent-session/failures/agent-session-write-notice-copy'
import { structuredAgentSessionBlocksTooLarge } from '../../../../../../../shared/rpc-contract/structured-agent-session/structured-agent-session-message-params'
import { AGENT_SESSION_SEND_SKILLS_RUNTIME_CAPABILITY } from '../../../../../../../shared/agent-session/lifecycle/operations/agent-session-create-capabilities'
import {
  structuredAgentSessionSendEvidence,
  type StructuredAgentSessionSendAnswer,
  type StructuredAgentSessionSendEvidence
} from '../../../../../../../shared/agent-session/requests/structured-agent-session-send-evidence'
import { ensureRuntimeEnvironmentCompatible } from '@/runtime/rpc/compatibility/runtime-compatibility-probe'
import type { RuntimeClientTarget } from '../../../../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { RuntimeRpcCallError } from '@/runtime/rpc/calls/runtime-rpc-result'
import { isRuntimeCompatBlockError } from '@/runtime/rpc/compatibility/runtime-protocol-compat'
import {
  agentSessionThrownFailure,
  readAgentSessionErrorRefusal,
  type AgentSessionWriteFailure
} from '../../../../../../../shared/agent-session/failures/agent-session-write-failure'
import { callStructuredAgentSession } from '@/runtime/native-chat/requests/structured-agent-session-call'
import { structuredAgentSessionHostSupports } from '@/runtime/native-chat/host-capabilities/structured-agent-session-host-support'
import type { StructuredAgentSessionPendingSend } from './structured-agent-session-pending-sends'
import { answersAsTeammateDevice } from '@/runtime/hosts/teammate-views/teammate-view-environment'
import { SHARED_BOT_HOST_ERRORS } from '../../../../../../../shared/bots/shared-bot-hosts'
import {
  assertGuardedSendReady,
  classifyGuardedPreSendError,
  guardedEnvironmentPinOptions,
  prepareGuardedSend,
  type GuardedCallOptions,
  type StructuredAgentSessionSendGuard
} from './structured-agent-session-guarded-send'
import {
  buildStructuredAgentSessionSendMutation,
  isMatchingGuardedRecordedSendResult,
  type StructuredAgentSessionGuardedNotSentReason
} from './structured-agent-session-send-slot'
// Only agentSession.send mutates; stops during earlier local/read-only work prove the request never went out.

const fences = new Map<string, number>()

export function noteStructuredAgentSessionFence(sessionId: string, fence: number | null): void {
  if (fence !== null) {
    fences.set(sessionId, fence)
  }
}

export function forgetStructuredAgentSessionFence(sessionId: string): void {
  fences.delete(sessionId)
}

export function resetStructuredAgentSessionFencesForTests(): void {
  fences.clear()
}

async function knownFence(
  target: RuntimeClientTarget,
  sessionId: string,
  callOptions?: GuardedCallOptions
): Promise<number | null> {
  const known = fences.get(sessionId)
  if (known !== undefined) {
    return known
  }
  // Current hosts ignore it; an older host checks it, so read the one it serves now.
  const history = await callStructuredAgentSession<AgentSessionHistoryResult>(
    target,
    'agentSession.history',
    { sessionId, direction: 'tail', limit: 1 },
    callOptions
  )
  const fence = history.page.fence ?? (!history.ok ? history.fence : undefined)
  if (typeof fence !== 'number') {
    return null
  }
  fences.set(sessionId, fence)
  return fence
}

export type StructuredAgentSessionSendAttempt =
  | {
      kind: 'answered'
      evidence: StructuredAgentSessionSendEvidence
      submission: AgentJournalSubmission | null
      cursor: AgentJournalCursor | null
      /** The refusal a thrown answer carried: what the host said, though it proves nothing. */
      thrownRefusal: AgentSessionWriteFailure | null
    }
  /** It failed before its request went out, so nothing was sent: why, in the composer's words. */
  | {
      kind: 'not-sent'
      parts: AgentSessionWriteNoticePart[]
      guardReason?: StructuredAgentSessionGuardedNotSentReason
      callerReason?: string
    }
  /** Held in Orca Cloud for a shared agent's host that is away, until that host records it. */
  | { kind: 'held' }

const NOT_SENT = agentSessionWriteNotDoneParts('composer-send')

/** The code a remote call gets when its environment's pairing or identity changed under it. */
const RUNTIME_ENVIRONMENT_CHANGED = 'runtime_environment_changed'

/** Explain pre-request compatibility blocks, host refusals or lost contact as not sent. */
function notSentParts(error: unknown): AgentSessionWriteNoticePart[] {
  if (isRuntimeCompatBlockError(error) && error instanceof Error) {
    return [{ text: error.message }, 'notDoneSend']
  }
  const rpcCode = error instanceof RuntimeRpcCallError ? error.code : undefined
  return readAgentSessionErrorRefusal(error)
    ? agentSessionWriteNoticeParts(agentSessionThrownFailure(error, rpcCode), 'composer-send')
    : ['unreachable', ...NOT_SENT]
}

/** A shared agent's host that wasn't reached: held for it, or why nothing was. */
function sharedBotHostAnswer(error: unknown): StructuredAgentSessionSendAttempt | null {
  if (!(error instanceof RuntimeRpcCallError)) {
    return null
  }
  switch (error.code) {
    case SHARED_BOT_HOST_ERRORS.held:
      return { kind: 'held' }
    case SHARED_BOT_HOST_ERRORS.tooLarge:
    case SHARED_BOT_HOST_ERRORS.unshared:
    case SHARED_BOT_HOST_ERRORS.failed:
      return { kind: 'not-sent', parts: [{ text: error.message }] }
    case SHARED_BOT_HOST_ERRORS.offline:
      return { kind: 'not-sent', parts: [{ text: error.message }, 'notDoneSend'] }
    default:
      return null
  }
}

function guardedNotSent(
  guardReason: StructuredAgentSessionGuardedNotSentReason,
  callerReason?: string,
  parts: AgentSessionWriteNoticePart[] = NOT_SENT
): StructuredAgentSessionSendAttempt {
  return {
    kind: 'not-sent',
    parts,
    guardReason,
    ...(callerReason !== undefined ? { callerReason } : {})
  }
}

const classifiedGuardedAttempt = (
  classified: ReturnType<typeof classifyGuardedPreSendError>,
  error: unknown
): StructuredAgentSessionSendAttempt | null =>
  classified === 'abandoned' || classified === null
    ? null
    : classified === 'pairing-changed'
      ? guardedNotSent('runtime-environment-changed', undefined, notSentParts(error))
      : guardedNotSent(classified.reason, classified.guardReason)

/** Null when the send was abandoned (a Stop, its deadline, the journal settling it) meanwhile. */
export async function attemptStructuredAgentSessionSend(args: {
  entry: StructuredAgentSessionPendingSend
  target: RuntimeClientTarget
  beforeIssue: () => void
  abandoned: () => boolean
  reconcile: (uncertain: boolean) => void
  guard?: StructuredAgentSessionSendGuard
  signal?: AbortSignal
}): Promise<StructuredAgentSessionSendAttempt | null> {
  const { entry, guard, target } = args
  // Measured as the host measures it, so a message it would refuse comes back saying why.
  if (structuredAgentSessionBlocksTooLarge(entry.body.blocks)) {
    return {
      kind: 'not-sent',
      parts: [...AGENT_SESSION_MESSAGE_TOO_LARGE_PARTS],
      ...(guard ? { guardReason: 'message-too-large' as const } : {})
    }
  }
  // A shared agent's host takes no fence, and needs no read first while it is away.
  const shared = guard ? false : answersAsTeammateDevice(target)
  const pin = guard ? guardedEnvironmentPinOptions(target, guard) : undefined
  let fence: number | null
  let body = entry.body
  try {
    // A shared host is checked by its share (and holds the message while away), not by a probe.
    if (guard) {
      const prep = await prepareGuardedSend(
        guard,
        entry.sessionId,
        target,
        args.abandoned,
        args.signal
      )
      if (prep === 'abandoned') {
        return null
      }
      if (prep !== 'ok') {
        return guardedNotSent(prep.reason, prep.guardReason)
      }
    } else if (target.kind === 'environment' && !shared) {
      await ensureRuntimeEnvironmentCompatible(target.environmentId)
    }
    const historyOptions =
      guard && pin
        ? {
            ...pin,
            ...(args.signal ? { signal: args.signal } : {}),
            beforeSend: () => assertGuardedSendReady(guard, entry.sessionId, target, args.abandoned)
          }
        : undefined
    fence = shared ? null : await knownFence(target, entry.sessionId, historyOptions)
    if (
      body.skills?.length &&
      !(await structuredAgentSessionHostSupports(
        target,
        AGENT_SESSION_SEND_SKILLS_RUNTIME_CAPABILITY
      ))
    ) {
      const { skills: _skills, ...compatibleBody } = body
      body = compatibleBody
    }
  } catch (error) {
    if (args.abandoned()) {
      return null
    }
    const classified = guard ? classifyGuardedPreSendError(error, false, args.abandoned) : null
    if (classified) {
      return classifiedGuardedAttempt(classified, error)
    }
    return {
      kind: 'not-sent',
      parts: notSentParts(error),
      ...(guard ? { guardReason: 'pre-send-failed' as const } : {})
    }
  }
  if (args.abandoned()) {
    return null
  }
  if (fence === null && !shared) {
    return guard ? guardedNotSent('fence-unavailable') : { kind: 'not-sent', parts: NOT_SENT }
  }
  if (!guard) {
    args.beforeIssue()
  }
  const params = buildStructuredAgentSessionSendMutation(entry, fence, body)
  type SendAnswer = AgentSessionMutationResult<AgentSessionSendResult>
  let answer: StructuredAgentSessionSendAnswer
  let outboundDispatched = !guard
  try {
    const sendOptions =
      guard && pin
        ? {
            ...pin,
            beforeSend: () => {
              assertGuardedSendReady(guard, entry.sessionId, target, args.abandoned)
              outboundDispatched = true
              args.beforeIssue()
            }
          }
        : target.kind === 'environment'
          ? { skipCompatibilityCheck: true as const }
          : undefined
    const result = await callStructuredAgentSession<SendAnswer>(
      target,
      'agentSession.send',
      params,
      sendOptions
    )
    answer = { kind: 'result', result }
  } catch (error) {
    const guardedCatch = guard
      ? classifyGuardedPreSendError(error, outboundDispatched, args.abandoned)
      : null
    if (guardedCatch) {
      args.reconcile(false)
      return classifiedGuardedAttempt(guardedCatch, error)
    }
    // Re-pairing errors are raised before forwarding, proving the request never went out.
    if (error instanceof RuntimeRpcCallError && error.code === RUNTIME_ENVIRONMENT_CHANGED) {
      args.reconcile(false)
      return { kind: 'not-sent', parts: notSentParts(error) }
    }
    const sharedAnswer = shared ? sharedBotHostAnswer(error) : null
    if (sharedAnswer) {
      args.reconcile(false)
      return sharedAnswer
    }
    answer = {
      kind: 'thrown',
      error,
      rpcCode: error instanceof RuntimeRpcCallError ? error.code : undefined
    }
  }
  const rawEvidence = structuredAgentSessionSendEvidence(answer)
  const evidence: StructuredAgentSessionSendEvidence =
    guard &&
    rawEvidence.kind === 'recorded' &&
    answer.kind === 'result' &&
    answer.result.ok &&
    !isMatchingGuardedRecordedSendResult(answer.result.value, entry.clientMessageId)
      ? { kind: 'uncertain' }
      : rawEvidence
  args.reconcile(evidence.kind === 'uncertain')
  // A recorded reply can still reconcile retained input after its caller's deadline.
  const value = answer.kind === 'result' && answer.result.ok ? answer.result.value : null
  return {
    kind: 'answered',
    evidence,
    submission: value && 'submission' in value ? value.submission : null,
    cursor: answer.kind === 'result' && answer.result.ok ? answer.result.cursor : null,
    thrownRefusal:
      answer.kind === 'thrown' && readAgentSessionErrorRefusal(answer.error)
        ? agentSessionThrownFailure(answer.error, answer.rpcCode)
        : null
  }
}
