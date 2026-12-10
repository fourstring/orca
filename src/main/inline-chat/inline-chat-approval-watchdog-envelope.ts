import { createHash } from 'node:crypto'
import type {
  AgentSessionCancelResult,
  AgentSessionMutationEnvelope,
  AgentSessionMutationResult
} from '../../shared/agent-session/agent-session-wire'
import type { AgentSessionRecord } from '../../shared/agent-session/lifecycle/agent-session-record'
import { computeAgentSessionPayloadFingerprint } from '../../shared/agent-session/lifecycle/operations/agent-session-mutation-envelope'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import type { StructuredAgentSessionCaller } from '../native-chat/agent-session-wire/host/structured-agent-session-host-types'

export const DEFAULT_INLINE_CHAT_APPROVAL_TIMEOUT_MS = 15 * 60 * 1_000
export const INLINE_CHAT_APPROVAL_WATCHDOG_CALLER: StructuredAgentSessionCaller = {
  callerKey: 'inline-chat:approval-watchdog'
}

const MAX_OPERATION_TIMESTAMP_MS = 9_999_999_999_999

export type InlineChatPendingApprovalPrompt = {
  turnId?: string
  itemId: string
  expectedRevision: number
}

export type InlineChatWatchdogTimerHandle = ReturnType<typeof setTimeout>

export type InlineChatWatchdogClock = {
  now: () => number
  setTimeout: (callback: () => void, delayMs: number) => InlineChatWatchdogTimerHandle
  clearTimeout: (handle: InlineChatWatchdogTimerHandle) => void
}

export type InlineChatApprovalWatchdogHost = {
  getSessionSubscriberCount: (sessionId: string) => number
  cancel: StructuredAgentSessionHost['cancel']
  deps?: {
    store?: {
      getRecord?: (sessionId: string) => Pick<AgentSessionRecord, 'purpose' | 'lease'> | null
      getConversation?: (sessionId: string) => Pick<AgentSessionRecord, 'purpose'> | null
    }
  }
}

export type InlineChatApprovalWatchdogDeps = {
  getHost?: () => InlineChatApprovalWatchdogHost | null
  timeoutMs?: number
  clock?: Partial<InlineChatWatchdogClock>
  caller?: StructuredAgentSessionCaller
  isInlineChatSession?: (sessionId: string) => boolean
  getExpectedRuntimeFence?: (sessionId: string) => number | null
  isPromptStillPending?: (
    sessionId: string,
    prompt: InlineChatPendingApprovalPrompt
  ) => boolean | Promise<boolean>
  onWatchdogCancelled?: (
    sessionId: string,
    prompt: InlineChatPendingApprovalPrompt,
    result: Extract<AgentSessionMutationResult<AgentSessionCancelResult>, { ok: true }>
  ) => void
  logger?: Pick<Console, 'warn'>
}

/** Deterministic operation id matching `parseAgentSessionOperationTimestamp` (`^\d{13}-[0-9a-f]{32}$`). */
export function buildInlineChatWatchdogCancelOperationId(params: {
  sessionId: string
  prompt: InlineChatPendingApprovalPrompt
  timestampMs: number
}): string {
  const safeTimestamp = Number.isFinite(params.timestampMs)
    ? Math.max(0, Math.min(MAX_OPERATION_TIMESTAMP_MS, Math.trunc(params.timestampMs)))
    : 0
  const prefix = String(safeTimestamp).padStart(13, '0')
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        'inline-chat-approval-watchdog',
        params.sessionId,
        params.prompt.turnId ?? null,
        params.prompt.itemId,
        params.prompt.expectedRevision
      ])
    )
    .digest('hex')
    .slice(0, 32)
  return `${prefix}-${digest}`
}

export function buildInlineChatWatchdogCancelEnvelope(params: {
  sessionId: string
  prompt: InlineChatPendingApprovalPrompt
  timestampMs: number
  expectedRuntimeFence: number | null
}): AgentSessionMutationEnvelope {
  const promptTarget = {
    itemId: params.prompt.itemId,
    expectedRevision: params.prompt.expectedRevision
  }
  const fields: Record<string, unknown> = {
    ...(params.prompt.turnId !== undefined ? { turnId: params.prompt.turnId } : {}),
    prompt: promptTarget
  }
  return {
    sessionId: params.sessionId,
    clientOperationId: buildInlineChatWatchdogCancelOperationId(params),
    expectedRuntimeFence: params.expectedRuntimeFence,
    payloadFingerprint: computeAgentSessionPayloadFingerprint({
      method: 'agentSession.cancel',
      sessionId: params.sessionId,
      fields
    })
  }
}
