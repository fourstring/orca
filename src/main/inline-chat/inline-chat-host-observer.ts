import type {
  AgentSessionStatusEvent,
  AgentSessionStatusSummary
} from '../../shared/agent-session/agent-session-wire'
import type { AgentJournalRenderItem } from '../../shared/agent-session/journal/agent-session-journal-types'
import type { AgentSessionTurnCompletionEvent } from '../../shared/agent-session/view/agent-session-turn-completion-wire'
import type { InlineChatThreadLiveState } from '../../shared/inline-chat/inline-chat-types'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import {
  getStructuredAgentSessionHost,
  onStructuredAgentSessionHostChanged
} from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { InlineChatPendingApprovalPrompt } from './inline-chat-approval-watchdog-envelope'
import { projectInlineChatLiveState } from './inline-chat-session-metadata'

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

export type InlineChatHostObserverDeps = {
  getHost?: () => InlineChatObservedHost | null
  subscribeHostChanged?: (listener: () => void) => () => void
  isHostInSameRuntime: (host: InlineChatObservedHost) => boolean
  onLiveStateChanged: (sessionId: string, liveState: InlineChatThreadLiveState) => void
  onPendingApproval: (sessionId: string, prompt: InlineChatPendingApprovalPrompt) => void
  onApprovalCleared: (sessionId: string) => void
  onSubscriberCountChanged: (sessionId: string, count: number) => void
  onTurnCompleted: (sessionId: string) => void
  onHostBound: (host: InlineChatObservedHost) => void
  logger?: Pick<Console, 'warn'>
}

function isHostInlineChatSession(host: InlineChatObservedHost, sessionId: string): boolean {
  const record =
    host.deps.store.getConversation(sessionId) ?? host.deps.store.getRecord(sessionId) ?? null
  return record?.purpose === 'inline-chat'
}

function toPendingApprovalPrompt(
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

/** Observes the same-runtime host for inline-chat live states, approvals, subscriber counts, and turns. */
export class InlineChatHostObserver {
  private readonly getHost: () => InlineChatObservedHost | null
  private readonly logger: Pick<Console, 'warn'>
  private readonly liveStates = new Map<string, InlineChatThreadLiveState>()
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
    this.syncHostBinding()
  }

  getLiveStateMap(): ReadonlyMap<string, InlineChatThreadLiveState> {
    return this.liveStates
  }

  forgetSession(sessionId: string): void {
    this.liveStates.delete(sessionId)
    this.deps.onApprovalCleared(sessionId)
  }

  async isPromptStillPending(
    sessionId: string,
    prompt: InlineChatPendingApprovalPrompt
  ): Promise<boolean> {
    const host = this.boundHost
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
    this.liveStates.clear()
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
  }

  private bindHost(host: InlineChatObservedHost): void {
    this.cleanups.push(
      host.subscribeStatus({
        id: 'inline-chat-service:status',
        emit: (event) => this.handleStatusEvent(host, event)
      }),
      host.subscribeTurnCompletions({
        id: 'inline-chat-service:turns',
        includePrompts: true,
        emit: (event) => this.handleTurnCompletionEvent(host, event),
        onState: (state) => {
          if (!isHostInlineChatSession(host, state.sessionId)) {
            return
          }
          if (state.pendingPromptIds.length === 0) {
            this.deps.onApprovalCleared(state.sessionId)
            return
          }
          this.syncPendingApproval(host, state.sessionId, state.pendingPromptIds)
        },
        onClosed: (sessionId) => {
          if (!isHostInlineChatSession(host, sessionId) && !this.liveStates.has(sessionId)) {
            return
          }
          this.deps.onApprovalCleared(sessionId)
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
    if (this.disposed || this.boundHost !== host) {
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
      event.sessionIds.forEach((sessionId) => this.forgetSession(sessionId))
    }
  }

  private observeStatusSummary(
    host: InlineChatObservedHost,
    summary: AgentSessionStatusSummary,
    isSnapshot: boolean
  ): void {
    const nextState = projectInlineChatLiveState(summary)
    if (isSnapshot) {
      this.liveStates.set(summary.sessionId, nextState)
    } else {
      this.updateLiveState(summary.sessionId, nextState)
    }
    if (summary.status !== 'attention' || summary.attentionAsksOnlyQuestions) {
      this.deps.onApprovalCleared(summary.sessionId)
    } else {
      this.syncPendingApproval(host, summary.sessionId)
    }
  }

  private handleTurnCompletionEvent(
    host: InlineChatObservedHost,
    event: AgentSessionTurnCompletionEvent
  ): void {
    if (this.disposed || this.boundHost !== host || event.type === 'end') {
      return
    }
    if (event.type === 'prompt') {
      const { sessionId, promptId, asksOnlyQuestions } = event.prompt
      if (!isHostInlineChatSession(host, sessionId)) {
        return
      }
      if (asksOnlyQuestions) {
        this.deps.onApprovalCleared(sessionId)
      } else {
        this.syncPendingApproval(host, sessionId, [promptId])
      }
      return
    }
    if (isHostInlineChatSession(host, event.completion.sessionId)) {
      this.deps.onTurnCompleted(event.completion.sessionId)
    }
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
        this.deps.onPendingApproval(sessionId, prompt)
        return
      }
    }
    const targetIds =
      candidatePromptIds && candidatePromptIds.length > 0
        ? candidatePromptIds
        : (host.publishedWork(sessionId)?.actionablePromptIds() ?? [])
    if (targetIds.length > 0) {
      void this.resolveFirstPendingApprovalAsync(host, sessionId, targetIds)
    }
  }

  private async resolveFirstPendingApprovalAsync(
    host: InlineChatObservedHost,
    sessionId: string,
    promptIds: readonly string[],
    index = 0
  ): Promise<void> {
    if (this.disposed || this.boundHost !== host || index >= promptIds.length) {
      return
    }
    try {
      const prompt = toPendingApprovalPrompt(await host.approvalPrompt(sessionId, promptIds[index]))
      if (this.disposed || this.boundHost !== host) {
        return
      }
      if (prompt) {
        this.deps.onPendingApproval(sessionId, prompt)
        return
      }
    } catch (error) {
      this.logger.warn(`[inline-chat] Failed reading approval prompt for ${sessionId}:`, error)
    }
    await this.resolveFirstPendingApprovalAsync(host, sessionId, promptIds, index + 1)
  }

  private updateLiveState(sessionId: string, nextState: InlineChatThreadLiveState): void {
    const previous = this.liveStates.get(sessionId) ?? 'idle'
    if (previous === nextState) {
      return
    }
    this.liveStates.set(sessionId, nextState)
    this.deps.onLiveStateChanged(sessionId, nextState)
  }
}
