// Electron-free protocol shared by the inline-chat DB worker and its main-thread client.

export const INLINE_CHAT_DB_STORES = ['inlineChat', 'domainRead'] as const

export type InlineChatDbStoreName = (typeof INLINE_CHAT_DB_STORES)[number]

export const INLINE_CHAT_DB_READ_ONLY_ERROR_CODE = 'inline_chat_database_read_only'
export const INLINE_CHAT_DB_REPLACED_ERROR_CODE = 'inline_chat_database_replaced'

export const FORGOTTEN_CHAT_META_PREFIX = 'journal.forgotten-chat:'

export type InlineChatDbSchemaAccess = 'current' | 'newer' | 'read-only'

export type InlineChatDbOpenState = {
  openGeneration: string
  fileIdentity: string | null
  schemaAccess: InlineChatDbSchemaAccess
  readOnly: boolean
  dbCreatedAt: number | null
}

export type InlineChatDbOpenResult = InlineChatDbOpenState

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
  /** When false on `open`, return `null` on confirmed ENOENT instead of creating a new file. */
  createIfMissing?: boolean
  /** Optional fence: fail closed if the backing file identity on disk no longer matches. */
  expectedFileIdentity?: string | null
  /** Optional fence: fail closed if the active physical open generation no longer matches. */
  expectedOpenGeneration?: string
}

export type InlineChatDbWorkerResponse =
  | { id: number; ok: true; value: unknown; openState?: InlineChatDbOpenState }
  | {
      id: number
      ok: false
      error: string
      code?: string
      openState?: InlineChatDbOpenState
    }

export type InlineChatDbWorkerCallOptions = {
  onlyExistingWorker?: boolean
  createIfMissing?: boolean
  expectedFileIdentity?: string | null
  expectedOpenGeneration?: string
  onOpenState?: (openState: InlineChatDbOpenState) => void
}

export type InlineChatDbWorkerCaller = {
  call: (
    store: InlineChatDbStoreName,
    path: string,
    op: string,
    args: unknown[],
    nowMs?: number,
    options?: InlineChatDbWorkerCallOptions
  ) => Promise<unknown>
  isRetiring?: () => boolean
  waitForRetirement?: (timeoutMs?: number) => Promise<boolean>
}
