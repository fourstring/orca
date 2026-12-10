import type { StructuredAgentSessionCaller } from '../native-chat/agent-session-wire/host/structured-agent-session-host-types'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import {
  buildInlineChatWatchdogCancelEnvelope,
  buildInlineChatWatchdogCancelOperationId,
  DEFAULT_INLINE_CHAT_APPROVAL_TIMEOUT_MS,
  INLINE_CHAT_APPROVAL_WATCHDOG_CALLER,
  type InlineChatApprovalWatchdogDeps,
  type InlineChatApprovalWatchdogHost,
  type InlineChatPendingApprovalPrompt,
  type InlineChatWatchdogClock,
  type InlineChatWatchdogTimerHandle
} from './inline-chat-approval-watchdog-envelope'

export {
  buildInlineChatWatchdogCancelEnvelope,
  buildInlineChatWatchdogCancelOperationId,
  DEFAULT_INLINE_CHAT_APPROVAL_TIMEOUT_MS,
  INLINE_CHAT_APPROVAL_WATCHDOG_CALLER
}
export type {
  InlineChatApprovalWatchdogDeps,
  InlineChatApprovalWatchdogHost,
  InlineChatPendingApprovalPrompt,
  InlineChatWatchdogClock,
  InlineChatWatchdogTimerHandle
}

type TrackedPendingApproval = {
  prompt: InlineChatPendingApprovalPrompt
  promptKey: string
  observedAtMs: number
  timer: InlineChatWatchdogTimerHandle | null
  cancelInFlight: boolean
}

function defaultSetTimeout(callback: () => void, delayMs: number): InlineChatWatchdogTimerHandle {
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

function createClock(overrides?: Partial<InlineChatWatchdogClock>): InlineChatWatchdogClock {
  return {
    now: overrides?.now ?? (() => Date.now()),
    setTimeout: overrides?.setTimeout ?? defaultSetTimeout,
    clearTimeout: overrides?.clearTimeout ?? ((handle) => globalThis.clearTimeout(handle))
  }
}

function promptIdentityKey(prompt: InlineChatPendingApprovalPrompt): string {
  return JSON.stringify([prompt.turnId ?? null, prompt.itemId, prompt.expectedRevision])
}

function normalizePrompt(prompt: InlineChatPendingApprovalPrompt): InlineChatPendingApprovalPrompt {
  return {
    ...(prompt.turnId !== undefined ? { turnId: prompt.turnId } : {}),
    itemId: prompt.itemId,
    expectedRevision: prompt.expectedRevision
  }
}

/** Cancels unviewed inline-chat approval prompts after `timeoutMs` (default 15m) of zero subscribers. */
export class InlineChatApprovalWatchdog {
  private readonly getHost: () => InlineChatApprovalWatchdogHost | null
  private readonly timeoutMs: number
  private readonly clock: InlineChatWatchdogClock
  private readonly caller: StructuredAgentSessionCaller
  private readonly logger: Pick<Console, 'warn'>
  private readonly pending = new Map<string, TrackedPendingApproval>()
  private readonly inFlightCancels = new Set<Promise<void>>()
  private disposed = false

  constructor(private readonly deps: InlineChatApprovalWatchdogDeps = {}) {
    this.getHost = deps.getHost ?? getStructuredAgentSessionHost
    this.timeoutMs = Math.max(0, deps.timeoutMs ?? DEFAULT_INLINE_CHAT_APPROVAL_TIMEOUT_MS)
    this.clock = createClock(deps.clock)
    this.caller = deps.caller ?? INLINE_CHAT_APPROVAL_WATCHDOG_CALLER
    this.logger = deps.logger ?? console
  }

  onPendingApproval(sessionId: string, prompt: InlineChatPendingApprovalPrompt): void {
    if (this.disposed) {
      return
    }
    const host = this.getHost()
    if (!host || !this.isInlineChat(host, sessionId)) {
      this.onApprovalCleared(sessionId)
      return
    }
    const normalized = normalizePrompt(prompt)
    const promptKey = promptIdentityKey(normalized)
    const existing = this.pending.get(sessionId)
    let entry: TrackedPendingApproval
    if (existing?.promptKey === promptKey) {
      entry = existing
    } else {
      if (existing) {
        this.clearEntryTimer(existing)
      }
      entry = {
        prompt: normalized,
        promptKey,
        observedAtMs: this.clock.now(),
        timer: null,
        cancelInFlight: false
      }
      this.pending.set(sessionId, entry)
    }
    this.reconcileTimerForSubscriberCount(
      sessionId,
      entry,
      host.getSessionSubscriberCount(sessionId)
    )
  }

  onApprovalCleared(sessionId: string): void {
    const existing = this.pending.get(sessionId)
    if (!existing) {
      return
    }
    this.clearEntryTimer(existing)
    this.pending.delete(sessionId)
  }

  onSubscriberCountChanged(sessionId: string, subscriberCount: number): void {
    if (this.disposed) {
      return
    }
    const entry = this.pending.get(sessionId)
    if (!entry) {
      return
    }
    if (subscriberCount > 0) {
      this.clearEntryTimer(entry)
      return
    }
    const host = this.getHost()
    if (!host || !this.isInlineChat(host, sessionId)) {
      this.onApprovalCleared(sessionId)
      return
    }
    this.reconcileTimerForSubscriberCount(
      sessionId,
      entry,
      Math.max(subscriberCount, host.getSessionSubscriberCount(sessionId))
    )
  }

  hasPendingApproval(sessionId: string): boolean {
    return this.pending.has(sessionId)
  }

  isTimerArmed(sessionId: string): boolean {
    const entry = this.pending.get(sessionId)
    return entry !== undefined && entry.timer !== null
  }

  listTrackedSessionIds(): string[] {
    return [...this.pending.keys()]
  }

  async whenIdle(): Promise<void> {
    await Promise.all(this.inFlightCancels)
  }

  dispose(): void {
    if (this.disposed) {
      return
    }
    this.disposed = true
    for (const entry of this.pending.values()) {
      this.clearEntryTimer(entry)
    }
    this.pending.clear()
  }

  private isInlineChat(host: InlineChatApprovalWatchdogHost, sessionId: string): boolean {
    if (this.deps.isInlineChatSession) {
      return this.deps.isInlineChatSession(sessionId)
    }
    const store = host.deps?.store
    if (!store?.getConversation && !store?.getRecord) {
      return true
    }
    const record = store.getConversation?.(sessionId) ?? store.getRecord?.(sessionId) ?? null
    return record?.purpose === 'inline-chat'
  }

  private expectedRuntimeFence(
    host: InlineChatApprovalWatchdogHost,
    sessionId: string
  ): number | null {
    if (this.deps.getExpectedRuntimeFence) {
      return this.deps.getExpectedRuntimeFence(sessionId)
    }
    return host.deps?.store?.getRecord?.(sessionId)?.lease.runtimeFence ?? null
  }

  private clearEntryTimer(entry: TrackedPendingApproval): void {
    if (entry.timer !== null) {
      this.clock.clearTimeout(entry.timer)
      entry.timer = null
    }
  }

  private reconcileTimerForSubscriberCount(
    sessionId: string,
    entry: TrackedPendingApproval,
    subscriberCount: number
  ): void {
    if (subscriberCount > 0) {
      this.clearEntryTimer(entry)
      return
    }
    if (entry.timer !== null || entry.cancelInFlight) {
      return
    }
    const expectedPromptKey = entry.promptKey
    entry.timer = this.clock.setTimeout(() => {
      const work = this.handleTimerFired(sessionId, expectedPromptKey)
      this.inFlightCancels.add(work)
      void work.finally(() => {
        this.inFlightCancels.delete(work)
      })
    }, this.timeoutMs)
  }

  private async handleTimerFired(sessionId: string, expectedPromptKey: string): Promise<void> {
    if (this.disposed) {
      return
    }
    const entry = this.pending.get(sessionId)
    if (!entry || entry.promptKey !== expectedPromptKey || entry.cancelInFlight) {
      return
    }
    entry.timer = null
    const host = this.getHost()
    if (!host || !this.isInlineChat(host, sessionId)) {
      this.pending.delete(sessionId)
      return
    }
    if (host.getSessionSubscriberCount(sessionId) > 0) {
      return
    }
    entry.cancelInFlight = true
    try {
      if (this.deps.isPromptStillPending) {
        const stillPending = await this.deps.isPromptStillPending(sessionId, entry.prompt)
        if (!stillPending) {
          if (this.pending.get(sessionId) === entry) {
            this.pending.delete(sessionId)
          }
          return
        }
      }
      if (
        this.disposed ||
        this.pending.get(sessionId) !== entry ||
        host.getSessionSubscriberCount(sessionId) > 0
      ) {
        return
      }
      const envelope = buildInlineChatWatchdogCancelEnvelope({
        sessionId,
        prompt: entry.prompt,
        timestampMs: entry.observedAtMs,
        expectedRuntimeFence: this.expectedRuntimeFence(host, sessionId)
      })
      const result = await host.cancel(this.caller, {
        envelope,
        ...(entry.prompt.turnId !== undefined ? { turnId: entry.prompt.turnId } : {}),
        prompt: {
          itemId: entry.prompt.itemId,
          expectedRevision: entry.prompt.expectedRevision
        }
      })
      if (this.disposed) {
        return
      }
      if (result.ok) {
        if (this.pending.get(sessionId) === entry) {
          this.pending.delete(sessionId)
        }
        try {
          this.deps.onWatchdogCancelled?.(sessionId, entry.prompt, result)
        } catch (callbackError) {
          this.logger.warn(
            `[inline-chat] onWatchdogCancelled callback threw for session ${sessionId}:`,
            callbackError
          )
        }
      } else {
        this.logger.warn(
          `[inline-chat] Approval watchdog cancel refused for session ${sessionId}:`,
          result.refusal
        )
      }
    } catch (error) {
      this.logger.warn(
        `[inline-chat] Approval watchdog cancel threw for session ${sessionId}:`,
        error
      )
    } finally {
      entry.cancelInFlight = false
    }
  }
}

export function createInlineChatApprovalWatchdog(
  deps?: InlineChatApprovalWatchdogDeps
): InlineChatApprovalWatchdog {
  return new InlineChatApprovalWatchdog(deps)
}
