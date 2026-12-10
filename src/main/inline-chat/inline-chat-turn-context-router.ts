import type { AgentSessionRecord } from '../../shared/agent-session/lifecycle/agent-session-record'
import type { StructuredAgentSessionLogger } from '../native-chat/agent-session-wire/host/structured-agent-session-logger'
import type { StructuredAgentSessionTurnContext } from '../native-chat/agent-session-wire/structured-agent-session-turn-context'

export type RouteStructuredAgentSessionTurnContextDeps = {
  getRecord: (sessionId: string) => AgentSessionRecord | null | undefined
  inlineChat:
    | StructuredAgentSessionTurnContext
    | (() => StructuredAgentSessionTurnContext | null | undefined)
  fallback?: StructuredAgentSessionTurnContext
  logger?: Pick<StructuredAgentSessionLogger, 'warn'>
}

export function routeStructuredAgentSessionTurnContext(
  deps: RouteStructuredAgentSessionTurnContextDeps
): StructuredAgentSessionTurnContext {
  const isInlineChat = (sessionId: string): boolean =>
    deps.getRecord(sessionId)?.purpose === 'inline-chat'

  const resolveInlineChat = (sessionId: string): StructuredAgentSessionTurnContext | null => {
    if (typeof deps.inlineChat !== 'function') {
      return deps.inlineChat
    }
    try {
      return deps.inlineChat() ?? null
    } catch (error) {
      deps.logger?.warn('resolving inline-chat turn context failed', {
        scope: 'inline-chat-turn-context',
        sessionId,
        error
      })
      return null
    }
  }

  const target = (sessionId: string): StructuredAgentSessionTurnContext | null =>
    isInlineChat(sessionId) ? resolveInlineChat(sessionId) : (deps.fallback ?? null)

  return {
    plan: async (sessionId, message, held, clientMessageId) =>
      (await target(sessionId)?.plan(sessionId, message, held, clientMessageId)) ?? null,
    launchUpdate: async (sessionId, message, held) =>
      (await target(sessionId)?.launchUpdate?.(sessionId, message, held)) ?? null,
    // Inline chat never renders instructions at launch; returning a key would pre-populate held === key and skip turn-1 delivery.
    launchedInstructions: (sessionId) =>
      isInlineChat(sessionId) ? null : (deps.fallback?.launchedInstructions?.(sessionId) ?? null),
    mentions: async (sessionId, message) =>
      (await target(sessionId)?.mentions?.(sessionId, message)) ?? null,
    handedOver: (sessionId, message) => {
      target(sessionId)?.handedOver?.(sessionId, message)
    },
    turnEnded: (sessionId, turnId, readItems, writeNote, ended) => {
      target(sessionId)?.turnEnded?.(sessionId, turnId, readItems, writeNote, ended)
    },
    turnReplied: (sessionId, turnId) => {
      target(sessionId)?.turnReplied?.(sessionId, turnId)
    }
  }
}
