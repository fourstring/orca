import type { AgentSessionRecord } from '../../shared/agent-session/lifecycle/agent-session-record'
import type { StructuredAgentSessionLogger } from '../native-chat/agent-session-wire/host/structured-agent-session-logger'
import type { StructuredAgentSessionTurnContext } from '../native-chat/agent-session-wire/structured-agent-session-turn-context'
import { InlineChatDatabaseReadOnlyError } from './inline-chat-database-types'

export const INLINE_CHAT_SQLITE_UNAVAILABLE_CODE = 'inline_chat_sqlite_unavailable' as const
export const INLINE_CHAT_ANCHOR_NOT_FOUND_CODE = 'inline_chat_anchor_not_found' as const
export const INLINE_CHAT_REPO_UNAVAILABLE_CODE = 'inline_chat_repo_unavailable' as const
export const INLINE_CHAT_DATABASE_READ_ONLY_CODE = 'inline_chat_database_read_only' as const
export const MAX_TRUNK_TRACKING_ROWS_PER_ANCHOR_STORE = 8

const INLINE_CHAT_STRUCTURED_ERROR_CODES: ReadonlySet<string> = new Set([
  INLINE_CHAT_SQLITE_UNAVAILABLE_CODE,
  INLINE_CHAT_ANCHOR_NOT_FOUND_CODE,
  INLINE_CHAT_REPO_UNAVAILABLE_CODE,
  INLINE_CHAT_DATABASE_READ_ONLY_CODE,
  'inline_chat_thread_not_found',
  'inline_chat_branch_item_not_found',
  'cross_worktree_fork_unsupported'
])

export class InlineChatUnavailableError extends Error {
  readonly code = INLINE_CHAT_SQLITE_UNAVAILABLE_CODE
  readonly reason = 'sqlite-unavailable' as const

  constructor(message = 'Quick chat is unavailable on this host because SQLite is not available.') {
    super(message)
    this.name = 'InlineChatUnavailableError'
  }
}

export class InlineChatAnchorNotFoundError extends Error {
  readonly code = INLINE_CHAT_ANCHOR_NOT_FOUND_CODE

  constructor(readonly anchorId: string) {
    super(`Inline chat anchor not found: ${anchorId}`)
    this.name = 'InlineChatAnchorNotFoundError'
  }
}

export class InlineChatRepoUnavailableError extends Error {
  readonly code = INLINE_CHAT_REPO_UNAVAILABLE_CODE

  constructor(readonly reason: 'wsl-skipped' | 'git-timeout' | 'git-error') {
    super(`Inline chat repository identity is unavailable (${reason}).`)
    this.name = 'InlineChatRepoUnavailableError'
  }
}

export type InlineChatRpcErrorShape = {
  code: string
  message: string
  data?: Record<string, unknown>
}

export function extractInlineChatRpcError(error: unknown): InlineChatRpcErrorShape | null {
  if (error instanceof InlineChatDatabaseReadOnlyError) {
    return {
      code: INLINE_CHAT_DATABASE_READ_ONLY_CODE,
      message: error.message
    }
  }
  if (error instanceof InlineChatUnavailableError) {
    return {
      code: error.code,
      message: error.message,
      data: { reason: error.reason }
    }
  }
  if (error instanceof InlineChatRepoUnavailableError) {
    return {
      code: error.code,
      message: error.message,
      data: { reason: error.reason }
    }
  }
  if (error instanceof InlineChatAnchorNotFoundError) {
    return {
      code: error.code,
      message: error.message,
      data: { anchorId: error.anchorId }
    }
  }
  if (
    error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string' &&
    INLINE_CHAT_STRUCTURED_ERROR_CODES.has(error.code)
  ) {
    return {
      code: error.code,
      message: error.message
    }
  }
  return null
}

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
    compacted: (sessionId) => {
      target(sessionId)?.compacted?.(sessionId)
    },
    compactionGeneration: (sessionId) => target(sessionId)?.compactionGeneration?.(sessionId) ?? 0,
    mentions: async (sessionId, message) =>
      (await target(sessionId)?.mentions?.(sessionId, message)) ?? null,
    handedOver: (sessionId, message) => {
      target(sessionId)?.handedOver?.(sessionId, message)
    },
    dispose: () => {
      deps.fallback?.dispose?.()
      if (typeof deps.inlineChat !== 'function') {
        deps.inlineChat?.dispose?.()
      }
    },
    turnRunning: (sessionId) => {
      target(sessionId)?.turnRunning?.(sessionId)
    },
    turnEnded: (sessionId, turnId, readItems, writeNote, ended, recordBotContextKeys) => {
      target(sessionId)?.turnEnded?.(
        sessionId,
        turnId,
        readItems,
        writeNote,
        ended,
        recordBotContextKeys
      )
    },
    turnReplied: (sessionId, turnId, readItems) => {
      target(sessionId)?.turnReplied?.(sessionId, turnId, readItems)
    }
  }
}
