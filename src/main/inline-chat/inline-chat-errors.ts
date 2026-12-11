import { InlineChatDatabaseReadOnlyError } from './inline-chat-database-types'

export const INLINE_CHAT_SQLITE_UNAVAILABLE_CODE = 'inline_chat_sqlite_unavailable' as const
export const INLINE_CHAT_ANCHOR_NOT_FOUND_CODE = 'inline_chat_anchor_not_found' as const
export const INLINE_CHAT_REPO_UNAVAILABLE_CODE = 'inline_chat_repo_unavailable' as const
export const INLINE_CHAT_DATABASE_READ_ONLY_CODE = 'inline_chat_database_read_only' as const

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

  constructor(
    message = 'Inline chat is unavailable on this host because SQLite is not available.'
  ) {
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
