import type {
  AgentSessionStatusEvent,
  AgentSessionStatusSummary
} from '../../shared/agent-session/agent-session-wire'
import type { AgentSessionTurnCompletionEvent } from '../../shared/agent-session/view/agent-session-turn-completion-wire'
import type { InlineChatThreadLiveState } from '../../shared/inline-chat/inline-chat-types'
import {
  getStructuredAgentSessionHost,
  onStructuredAgentSessionHostChanged
} from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import {
  type InlineChatPendingApprovalPrompt,
  isHostApprovalPromptStillPending,
  isHostInlineChatSession,
  resolveFirstPendingApprovalOnHost,
  toPendingApprovalPrompt,
  type InlineChatObservedHost
} from './inline-chat-approval-watchdog-envelope'
import {
  InlineChatLiveStateEpochTracker,
  type InlineChatLiveStateEpoch
} from './inline-chat-live-state-epochs'
import { projectInlineChatLiveState } from './inline-chat-session-metadata'

export type { InlineChatLiveStateEpoch, InlineChatObservedHost }

export type InlineChatHostObserverDeps = {
  getHost?: () => InlineChatObservedHost | null
  subscribeHostChanged?: (listener: () => void) => () => void
  isHostInSameRuntime: (host: InlineChatObservedHost) => boolean
  onLiveStateChanged: (sessionId: string, liveState: InlineChatThreadLiveState) => void
  onPendingApproval: (sessionId: string, prompt: InlineChatPendingApprovalPrompt) => void
  onApprovalCleared: (sessionId: string) => void
  onSubscriberCountChanged: (sessionId: string, count: number) => void
  onTurnCompleted: (sessionId: string, turnId: string) => void
  onHostBound: (host: InlineChatObservedHost) => void
  logger?: Pick<Console, 'warn'>
}

let nextHostObserverId = 0

/** Observes the same-runtime host for inline-chat live states, approvals, subscriber counts, and turns. */
export class InlineChatHostObserver {
  private readonly observerId = ++nextHostObserverId
  private readonly getHost: () => InlineChatObservedHost | null
  private readonly logger: Pick<Console, 'warn'>
  private readonly liveStates = new InlineChatLiveStateEpochTracker()
  private readonly approvalEpochs = new Map<string, number>()
  private nextApprovalEpoch = 0
  private readonly stopHostChanged: () => void
  private boundHost: InlineChatObservedHost | null = null
  private cleanups: (() => void)[] = []
  private disposed = false

  constructor(private readonly deps: InlineChatHostObserverDeps) {
    this.getHost = deps.getHost ?? getStructuredAgentSessionHost
    this.logger = deps.logger ?? console
    this.stopHostChanged = (deps.subscribeHostChanged ?? onStructuredAgentSessionHostChanged)(() =>
      this.syncHostBinding()
    )
  }

  getLiveStateMap(): ReadonlyMap<string, InlineChatThreadLiveState> {
    return this.liveStates.getMap()
  }

  captureLiveStateEpoch(sessionId: string): InlineChatLiveStateEpoch {
    return this.liveStates.capture(sessionId)
  }

  isLiveStateEpochCurrent(sessionId: string, captured: InlineChatLiveStateEpoch): boolean {
    return !this.disposed && this.liveStates.isCurrent(sessionId, captured)
  }

  seedObservedLiveStateIfUnset(
    sessionId: string,
    liveState: InlineChatThreadLiveState,
    expectedEpoch?: InlineChatLiveStateEpoch
  ): void {
    if (this.disposed || !this.boundHost) {
      return
    }
    this.liveStates.seedIfUnset(sessionId, liveState, expectedEpoch)
  }

  forgetSession(sessionId: string): void {
    this.liveStates.forget(sessionId)
    this.clearApproval(sessionId)
  }

  isPromptStillPending(
    sessionId: string,
    prompt: InlineChatPendingApprovalPrompt
  ): Promise<boolean> {
    return isHostApprovalPromptStillPending(this.boundHost, sessionId, prompt)
  }

  syncHostBinding(): void {
    if (this.disposed) {
      return
    }
    const candidate = this.getHost()
    const nextHost = candidate && this.deps.isHostInSameRuntime(candidate) ? candidate : null
    if (nextHost === this.boundHost) {
      return
    }
    this.detachBoundHost()
    if (!nextHost) {
      return
    }
    this.boundHost = nextHost
    this.bindHost(nextHost)
  }

  dispose(): void {
    if (this.disposed) {
      return
    }
    this.disposed = true
    this.stopHostChanged()
    this.detachBoundHost()
  }

  private detachBoundHost(): void {
    const prev = this.cleanups
    this.cleanups = []
    this.boundHost = null
    for (const cleanup of prev) {
      try {
        cleanup()
      } catch (error) {
        this.logger.warn('[inline-chat] Failed detaching host observer subscription:', error)
      }
    }
    const previousStates = this.liveStates.detachHost()
    const approvalSessionIds = new Set<string>(this.approvalEpochs.keys())
    for (const [sessionId] of previousStates) {
      approvalSessionIds.add(sessionId)
    }
    this.approvalEpochs.clear()
    for (const sessionId of approvalSessionIds) {
      this.deps.onApprovalCleared(sessionId)
    }
    if (!this.disposed) {
      for (const [sessionId, previousState] of previousStates) {
        if (previousState !== 'idle') {
          this.deps.onLiveStateChanged(sessionId, 'idle')
        }
      }
    }
  }

  private bindHost(host: InlineChatObservedHost): void {
    this.liveStates.bumpHost()
    this.cleanups.push(
      host.subscribeStatus({
        id: `inline-chat-service:${this.observerId}:status`,
        emit: (event) => this.handleStatusEvent(host, event)
      }),
      host.subscribeTurnCompletions({
        id: `inline-chat-service:${this.observerId}:turns`,
        includePrompts: true,
        emit: (event) => this.handleTurnCompletionEvent(host, event),
        onState: (state) => {
          if (!this.isCurrentHost(host) || !isHostInlineChatSession(host, state.sessionId)) {
            return
          }
          if (state.pendingPromptIds.length === 0) {
            this.clearApproval(state.sessionId)
          } else {
            this.syncPendingApproval(host, state.sessionId, state.pendingPromptIds)
          }
        },
        onClosed: (sessionId) => {
          if (!this.isCurrentHost(host)) {
            return
          }
          this.liveStates.bumpSession(sessionId)
          if (
            !isHostInlineChatSession(host, sessionId) &&
            !this.liveStates.has(sessionId) &&
            !this.approvalEpochs.has(sessionId)
          ) {
            return
          }
          this.clearApproval(sessionId)
          this.updateLiveState(sessionId, 'idle')
        }
      })
    )
    if (typeof host.onSessionSubscriberCountChanged === 'function') {
      this.cleanups.push(
        host.onSessionSubscriberCountChanged((sessionId, count) => {
          if (isHostInlineChatSession(host, sessionId)) {
            this.deps.onSubscriberCountChanged(sessionId, count)
          }
        })
      )
    }
    this.deps.onHostBound(host)
  }

  private handleStatusEvent(host: InlineChatObservedHost, event: AgentSessionStatusEvent): void {
    if (!this.isCurrentHost(host)) {
      return
    }
    if (event.type === 'snapshot') {
      for (const summary of event.sessions) {
        if (summary.purpose === 'inline-chat') {
          this.observeStatusSummary(host, summary, true)
        }
      }
    } else if (event.type === 'status' && event.session.purpose === 'inline-chat') {
      this.observeStatusSummary(host, event.session, false)
    } else if (event.type === 'removed') {
      for (const sessionId of event.sessionIds) {
        const previous = this.liveStates.forget(sessionId)
        if (previous !== undefined || this.approvalEpochs.has(sessionId)) {
          this.clearApproval(sessionId)
          if (previous !== undefined && previous !== 'idle') {
            this.deps.onLiveStateChanged(sessionId, 'idle')
          }
        }
      }
    }
  }

  private observeStatusSummary(
    host: InlineChatObservedHost,
    summary: AgentSessionStatusSummary,
    isSnapshot: boolean
  ): void {
    const nextState = projectInlineChatLiveState(summary)
    if (isSnapshot && !this.liveStates.has(summary.sessionId)) {
      this.liveStates.setIfUnset(summary.sessionId, nextState)
    } else {
      this.updateLiveState(summary.sessionId, nextState)
    }
    if (summary.status !== 'attention' || summary.attentionAsksOnlyQuestions) {
      this.clearApproval(summary.sessionId)
    } else {
      this.syncPendingApproval(host, summary.sessionId)
    }
  }

  private handleTurnCompletionEvent(
    host: InlineChatObservedHost,
    event: AgentSessionTurnCompletionEvent
  ): void {
    if (!this.isCurrentHost(host) || event.type === 'end') {
      return
    }
    if (event.type === 'prompt') {
      const { sessionId, promptId, asksOnlyQuestions } = event.prompt
      if (!isHostInlineChatSession(host, sessionId)) {
        return
      }
      if (asksOnlyQuestions) {
        this.clearApproval(sessionId)
      } else {
        this.syncPendingApproval(host, sessionId, [promptId])
      }
      return
    }
    if (isHostInlineChatSession(host, event.completion.sessionId)) {
      this.deps.onTurnCompleted(event.completion.sessionId, event.completion.turnId)
    }
  }

  private bumpApprovalEpoch(sessionId: string): number {
    const next = ++this.nextApprovalEpoch
    this.approvalEpochs.set(sessionId, next)
    return next
  }

  private clearApproval(sessionId: string): void {
    this.approvalEpochs.delete(sessionId)
    this.deps.onApprovalCleared(sessionId)
  }

  private syncPendingApproval(
    host: InlineChatObservedHost,
    sessionId: string,
    candidatePromptIds?: readonly string[]
  ): void {
    const published = host.publishedWork(sessionId)?.actionablePrompts() ?? []
    for (const item of published) {
      const prompt = toPendingApprovalPrompt(item)
      if (prompt) {
        this.bumpApprovalEpoch(sessionId)
        this.deps.onPendingApproval(sessionId, prompt)
        return
      }
    }
    const targetIds =
      candidatePromptIds && candidatePromptIds.length > 0
        ? candidatePromptIds
        : (host.publishedWork(sessionId)?.actionablePromptIds() ?? [])
    if (targetIds.length === 0) {
      return
    }
    const epoch = this.bumpApprovalEpoch(sessionId)
    void resolveFirstPendingApprovalOnHost({
      host,
      sessionId,
      promptIds: targetIds,
      isStillCurrent: () =>
        !this.disposed && this.boundHost === host && this.approvalEpochs.get(sessionId) === epoch,
      onFound: (prompt) => this.deps.onPendingApproval(sessionId, prompt),
      logger: this.logger
    })
  }

  private isCurrentHost(host: InlineChatObservedHost): boolean {
    return !this.disposed && this.boundHost === host
  }

  private updateLiveState(sessionId: string, nextState: InlineChatThreadLiveState): void {
    if (this.liveStates.update(sessionId, nextState)) {
      this.deps.onLiveStateChanged(sessionId, nextState)
    }
  }
}
