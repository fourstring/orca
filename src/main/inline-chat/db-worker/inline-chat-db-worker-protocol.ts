// Electron-free protocol shared by the inline-chat DB worker and its main-thread client.

export const INLINE_CHAT_DB_STORES = ['inlineChat', 'domainRead'] as const

export type InlineChatDbStoreName = (typeof INLINE_CHAT_DB_STORES)[number]

export const INLINE_CHAT_DB_READ_ONLY_ERROR_CODE = 'inline_chat_database_read_only'

export const FORGOTTEN_CHAT_META_PREFIX = 'journal.forgotten-chat:'

export type InlineChatDbOpenResult = {
  readOnly: boolean
  dbCreatedAt: number | null
}

export type DomainSessionMetadataReadResult = {
  providers: [string, string][]
  messageCounts: [string, number][]
  warning?: string
}

export type DomainForgottenChatTombstonesReadResult = {
  tombstones: string[]
  warning?: string
}

export type DomainProviderHandleRow = {
  sessionId: string
  recordJson: string
}

export type DomainProviderHandleReadResult = {
  readable: boolean
  rows: DomainProviderHandleRow[]
  warning?: string
}

export type DomainReadOp =
  | 'readSessionMetadata'
  | 'readForgottenChatTombstones'
  | 'readProviderHandleRows'

export type InlineChatDbWorkerRequest = {
  id: number
  store: InlineChatDbStoreName
  /** Database path (or virtual `:memory:#<n>` handle key for isolated in-memory databases). */
  path: string
  op: string
  args: unknown[]
  /** Caller-supplied timestamp for mutating inline-chat operations to preserve deterministic clocks. */
  nowMs?: number
}

export type InlineChatDbWorkerResponse =
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; error: string; code?: string }
