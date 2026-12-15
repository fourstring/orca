import type { AgentJournalRenderItem } from '../../shared/agent-session/journal/agent-session-journal-types'
import { createHash } from 'node:crypto'
import type {
  AgentSessionCancelResult,
  AgentSessionMutationEnvelope,
  AgentSessionMutationResult
} from '../../shared/agent-session/agent-session-wire'
import type { AgentSessionWireRefusal } from '../../shared/agent-session/failures/agent-session-wire-refusals'
import type { AgentSessionRecord } from '../../shared/agent-session/lifecycle/agent-session-record'
import { computeAgentSessionPayloadFingerprint } from '../../shared/agent-session/lifecycle/operations/agent-session-mutation-envelope'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import type { StructuredAgentSessionCaller } from '../native-chat/agent-session-wire/host/structured-agent-session-host-types'

export const DEFAULT_INLINE_CHAT_APPROVAL_TIMEOUT_MS = 15 * 60 * 1_000
export const INLINE_CHAT_APPROVAL_WATCHDOG_CALLER: StructuredAgentSessionCaller = {
  callerKey: 'inline-chat:approval-watchdog'
}

const MAX_OPERATION_TIMESTAMP_MS = 9_999_999_999_999

const TERMINAL_CANCEL_REFUSAL_CODES = new Set<AgentSessionWireRefusal['code']>([
  'agent_session_already_resolved',
  'agent_session_item_revision_stale',
  'agent_session_identity_required'
])

const TERMINAL_CANCEL_REFUSAL_REASONS = new Set<string>([
  'promptAlreadyResolved',
  'promptMoved',
  'promptGone',
  'promptOwnerEnded',
  'recordMissing',
  'sessionNotAttached',
  'conversationCleared',
  'savedConversationMissing',
  'requestMalformed',
  'operationIdInvalid'
])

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

/** True when a cancel refusal proves the tracked prompt or session cannot be cancelled on retry. */
export function isTerminalWatchdogCancelRefusal(refusal: AgentSessionWireRefusal): boolean {
  if (TERMINAL_CANCEL_REFUSAL_CODES.has(refusal.code)) {
    return true
  }
  const details = refusal.details
  const reason =
    details && 'reason' in details && typeof details.reason === 'string' ? details.reason : null
  return reason !== null && TERMINAL_CANCEL_REFUSAL_REASONS.has(reason)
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

function defaultWatchdogSetTimeout(
  callback: () => void,
  delayMs: number
): InlineChatWatchdogTimerHandle {
  const handle = globalThis.setTimeout(callback, delayMs)
  if (
    typeof handle === 'object' &&
    handle !== null &&
    'unref' in handle &&
    typeof handle.unref === 'function'
  ) {
    handle.unref()
  }
  return handle
}

export function createInlineChatWatchdogClock(
  overrides?: Partial<InlineChatWatchdogClock>
): InlineChatWatchdogClock {
  return {
    now: overrides?.now ?? (() => Date.now()),
    setTimeout: overrides?.setTimeout ?? defaultWatchdogSetTimeout,
    clearTimeout: overrides?.clearTimeout ?? ((handle) => globalThis.clearTimeout(handle))
  }
}

export function normalizeInlineChatPendingPrompt(
  prompt: InlineChatPendingApprovalPrompt
): InlineChatPendingApprovalPrompt {
  return {
    ...(prompt.turnId !== undefined ? { turnId: prompt.turnId } : {}),
    itemId: prompt.itemId,
    expectedRevision: prompt.expectedRevision
  }
}

export function inlineChatPromptIdentityKey(prompt: InlineChatPendingApprovalPrompt): string {
  return JSON.stringify([prompt.turnId ?? null, prompt.itemId, prompt.expectedRevision])
}

/** Fail closed when neither explicit predicate nor store metadata proves `purpose === 'inline-chat'`. */
export function isWatchdogInlineChatSession(
  deps: Pick<InlineChatApprovalWatchdogDeps, 'isInlineChatSession'>,
  host: InlineChatApprovalWatchdogHost,
  sessionId: string
): boolean {
  if (deps.isInlineChatSession) {
    return deps.isInlineChatSession(sessionId)
  }
  const store = host.deps?.store
  if (!store?.getConversation && !store?.getRecord) {
    return false
  }
  const record = store.getConversation?.(sessionId) ?? store.getRecord?.(sessionId) ?? null
  return record?.purpose === 'inline-chat'
}

export function resolveWatchdogExpectedFence(
  deps: Pick<InlineChatApprovalWatchdogDeps, 'getExpectedRuntimeFence'>,
  host: InlineChatApprovalWatchdogHost,
  sessionId: string
): number | null {
  if (deps.getExpectedRuntimeFence) {
    return deps.getExpectedRuntimeFence(sessionId)
  }
  return host.deps?.store?.getRecord?.(sessionId)?.lease.runtimeFence ?? null
}

export type InlineChatObservedHost = Pick<
  StructuredAgentSessionHost,
  | 'deps'
  | 'subscribeStatus'
  | 'subscribeTurnCompletions'
  | 'readStatusSummary'
  | 'publishedWork'
  | 'approvalPrompt'
  | 'getSessionSubscriberCount'
  | 'agentRunning'
  | 'cancel'
> & {
  onSessionSubscriberCountChanged?: (
    listener: (sessionId: string, count: number) => void
  ) => () => void
}

export function isHostInlineChatSession(host: InlineChatObservedHost, sessionId: string): boolean {
  const record =
    host.deps.store.getConversation(sessionId) ?? host.deps.store.getRecord(sessionId) ?? null
  return record?.purpose === 'inline-chat'
}

export function toPendingApprovalPrompt(
  item: AgentJournalRenderItem | null | undefined
): InlineChatPendingApprovalPrompt | null {
  if (!item || item.body.kind !== 'approval' || item.body.resolution.state !== 'pending') {
    return null
  }
  const turnId = item.turnScope?.kind === 'turn' ? item.turnScope.turnItemId : undefined
  return {
    itemId: item.itemId,
    expectedRevision: item.revision,
    ...(turnId !== undefined ? { turnId } : {})
  }
}

export async function isHostApprovalPromptStillPending(
  host: InlineChatObservedHost | null,
  sessionId: string,
  prompt: InlineChatPendingApprovalPrompt
): Promise<boolean> {
  if (!host || !isHostInlineChatSession(host, sessionId)) {
    return false
  }
  const published = host
    .publishedWork(sessionId)
    ?.actionablePrompts()
    .find((item) => item.itemId === prompt.itemId)
  if (published) {
    return toPendingApprovalPrompt(published)?.expectedRevision === prompt.expectedRevision
  }
  try {
    const resolved = toPendingApprovalPrompt(await host.approvalPrompt(sessionId, prompt.itemId))
    return resolved?.expectedRevision === prompt.expectedRevision
  } catch {
    return false
  }
}

export async function resolveFirstPendingApprovalOnHost(params: {
  host: InlineChatObservedHost
  sessionId: string
  promptIds: readonly string[]
  isStillCurrent: () => boolean
  onFound: (prompt: InlineChatPendingApprovalPrompt) => void
  logger: Pick<Console, 'warn'>
  index?: number
}): Promise<void> {
  const index = params.index ?? 0
  if (!params.isStillCurrent() || index >= params.promptIds.length) {
    return
  }
  try {
    const prompt = toPendingApprovalPrompt(
      await params.host.approvalPrompt(params.sessionId, params.promptIds[index])
    )
    if (!params.isStillCurrent()) {
      return
    }
    if (prompt) {
      params.onFound(prompt)
      return
    }
  } catch (error) {
    params.logger.warn(
      `[inline-chat] Failed reading approval prompt for ${params.sessionId}:`,
      error
    )
  }
  await resolveFirstPendingApprovalOnHost({ ...params, index: index + 1 })
}
