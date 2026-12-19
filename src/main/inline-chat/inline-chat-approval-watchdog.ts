import type { StructuredAgentSessionCaller } from '../native-chat/agent-session-wire/host/structured-agent-session-host-types'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import {
  buildInlineChatWatchdogCancelEnvelope,
  createInlineChatWatchdogClock,
  DEFAULT_INLINE_CHAT_APPROVAL_TIMEOUT_MS,
  INLINE_CHAT_APPROVAL_WATCHDOG_CALLER,
  inlineChatPromptIdentityKey,
  isTerminalWatchdogCancelRefusal,
  isWatchdogInlineChatSession,
  normalizeInlineChatPendingPrompt,
  resolveWatchdogExpectedFence,
  type InlineChatApprovalWatchdogDeps,
  type InlineChatApprovalWatchdogHost,
  type InlineChatPendingApprovalPrompt,
  type InlineChatWatchdogClock,
  type InlineChatWatchdogTimerHandle
} from './inline-chat-approval-watchdog-envelope'

type TrackedPendingApproval = {
  prompt: InlineChatPendingApprovalPrompt
  promptKey: string
  observedAtMs: number
  subscriberEpoch: number
  timer: InlineChatWatchdogTimerHandle | null
  cancelInFlight: boolean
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
    this.clock = createInlineChatWatchdogClock(deps.clock)
    this.caller = deps.caller ?? INLINE_CHAT_APPROVAL_WATCHDOG_CALLER
    this.logger = deps.logger ?? console
  }

  onPendingApproval(sessionId: string, prompt: InlineChatPendingApprovalPrompt): void {
    if (this.disposed) {
      return
    }
    const host = this.getHost()
    if (!host || !isWatchdogInlineChatSession(this.deps, host, sessionId)) {
      this.onApprovalCleared(sessionId)
      return
    }
    const normalized = normalizeInlineChatPendingPrompt(prompt)
    const promptKey = inlineChatPromptIdentityKey(normalized)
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
        subscriberEpoch: 0,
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
      entry.subscriberEpoch += 1
      this.clearEntryTimer(entry)
      return
    }
    const host = this.getHost()
    if (!host || !isWatchdogInlineChatSession(this.deps, host, sessionId)) {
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
      entry.subscriberEpoch += 1
      this.clearEntryTimer(entry)
      return
    }
    if (entry.timer !== null || entry.cancelInFlight) {
      return
    }
    const expectedPromptKey = entry.promptKey
    entry.timer = this.clock.setTimeout(() => {
      const work = this.handleTimerFired(sessionId, expectedPromptKey).catch(() => {})
      this.inFlightCancels.add(work)
      void work.finally(() => {
        this.inFlightCancels.delete(work)
      })
    }, this.timeoutMs)
  }

  private rearmEntryIfStillPending(sessionId: string, entry: TrackedPendingApproval): void {
    if (this.disposed || this.pending.get(sessionId) !== entry) {
      return
    }
    try {
      const activeHost = this.getHost()
      if (!activeHost || !isWatchdogInlineChatSession(this.deps, activeHost, sessionId)) {
        this.pending.delete(sessionId)
        return
      }
      this.reconcileTimerForSubscriberCount(
        sessionId,
        entry,
        activeHost.getSessionSubscriberCount(sessionId)
      )
    } catch (error) {
      this.logger.warn(
        `[inline-chat] Failed to re-arm approval watchdog for session ${sessionId}:`,
        error
      )
    }
  }

  private async handleTimerFired(sessionId: string, expectedPromptKey: string): Promise<void> {
    let entry: TrackedPendingApproval | undefined
    try {
      if (this.disposed) {
        return
      }
      const current = this.pending.get(sessionId)
      if (!current || current.promptKey !== expectedPromptKey || current.cancelInFlight) {
        return
      }
      entry = current
      entry.timer = null
      const firedEpoch = entry.subscriberEpoch
      const host = this.getHost()
      if (!host || !isWatchdogInlineChatSession(this.deps, host, sessionId)) {
        this.pending.delete(sessionId)
        return
      }
      if (host.getSessionSubscriberCount(sessionId) > 0) {
        entry.subscriberEpoch += 1
        return
      }
      entry.cancelInFlight = true
      if (this.deps.isPromptStillPending) {
        const stillPending = await this.deps.isPromptStillPending(sessionId, entry.prompt)
        if (!stillPending) {
          if (this.pending.get(sessionId) === entry) {
            this.pending.delete(sessionId)
          }
          return
        }
      }
      const activeHost = this.getHost()
      if (
        this.disposed ||
        this.pending.get(sessionId) !== entry ||
        entry.subscriberEpoch !== firedEpoch ||
        !activeHost ||
        !isWatchdogInlineChatSession(this.deps, activeHost, sessionId) ||
        activeHost.getSessionSubscriberCount(sessionId) > 0
      ) {
        return
      }
      const envelope = buildInlineChatWatchdogCancelEnvelope({
        sessionId,
        prompt: entry.prompt,
        timestampMs: entry.observedAtMs,
        expectedRuntimeFence: resolveWatchdogExpectedFence(this.deps, activeHost, sessionId)
      })
      const result = await activeHost.cancel(this.caller, {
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
        if (result.value.cancelled) {
          try {
            this.deps.onWatchdogCancelled?.(sessionId, entry.prompt, result)
          } catch (callbackError) {
            this.logger.warn(
              `[inline-chat] onWatchdogCancelled callback threw for session ${sessionId}:`,
              callbackError
            )
          }
        }
        return
      }
      if (isTerminalWatchdogCancelRefusal(result.refusal)) {
        if (this.pending.get(sessionId) === entry) {
          this.pending.delete(sessionId)
        }
        return
      }
      this.logger.warn(
        `[inline-chat] Approval watchdog cancel refused for session ${sessionId}:`,
        result.refusal
      )
    } catch (error) {
      this.logger.warn(
        `[inline-chat] Approval watchdog cancel threw for session ${sessionId}:`,
        error
      )
    } finally {
      if (entry) {
        entry.cancelInFlight = false
        this.rearmEntryIfStillPending(sessionId, entry)
      }
    }
  }
}

export function createInlineChatApprovalWatchdog(
  deps?: InlineChatApprovalWatchdogDeps
): InlineChatApprovalWatchdog {
  return new InlineChatApprovalWatchdog(deps)
}
