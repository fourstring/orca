// Electron-free protocol shared by the inline-chat DB worker and its main-thread client.
import { InlineChatDatabaseReplacedError } from '../inline-chat-database-types'

export type InlineChatDbGenerationFence = {
  expectedOpenGeneration?: string
  requireWritable?: boolean
}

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
  /** Stable pre/post `(dev, ino, size, mtimeNs)` stamp verified inside the worker around the SQLite read. */
  fileStamp?: string
  /** Worker-verified file stamp plus SQLite main/WAL header snapshot for synchronous post-read confirmation. */
  snapshotStamp?: string
  /** True when the backing file or WAL changed mid-read so the caller may retry boundedly. */
  changed?: boolean
  warning?: string
}

export type DomainDbStampConfirmResult =
  | { readonly kind: 'matched' }
  | { readonly kind: 'changed' }
  | { readonly kind: 'unreadable' }

export type DomainReadOp =
  | 'readSessionMetadata'
  | 'readForgottenChatTombstones'
  | 'readProviderHandleRows'
  | 'confirmDomainDbStamp'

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
  /** Optional fence: fail closed if the persisted `schema_meta.db_created_at` watermark no longer matches. */
  expectedDbCreatedAt?: number | null
  /** Optional fence: fail closed if the active physical open generation no longer matches. */
  expectedOpenGeneration?: string
  /** Optional fence: require live writable schema access and atomic snapshot verification. */
  requireWritable?: boolean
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
  expectedDbCreatedAt?: number | null
  expectedOpenGeneration?: string
  requireWritable?: boolean
  onOpenState?: (openState: InlineChatDbOpenState) => void
}

export function createInlineChatDbWorkerRequest(
  id: number,
  store: InlineChatDbStoreName,
  path: string,
  op: string,
  args: unknown[],
  nowMs?: number,
  options?: InlineChatDbWorkerCallOptions
): InlineChatDbWorkerRequest {
  return {
    id,
    store,
    path,
    op,
    args,
    ...(nowMs !== undefined ? { nowMs } : {}),
    ...(options?.createIfMissing !== undefined ? { createIfMissing: options.createIfMissing } : {}),
    ...(options?.expectedFileIdentity !== undefined
      ? { expectedFileIdentity: options.expectedFileIdentity }
      : {}),
    ...(options?.expectedDbCreatedAt !== undefined
      ? { expectedDbCreatedAt: options.expectedDbCreatedAt }
      : {}),
    ...(options?.expectedOpenGeneration !== undefined
      ? { expectedOpenGeneration: options.expectedOpenGeneration }
      : {}),
    ...(options?.requireWritable === true ? { requireWritable: true } : {})
  }
}

export type InlineChatDbWorkerCaller = {
  readonly disposalSignal?: AbortSignal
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

export function assertExpectedInlineChatFileIdentity(
  actual: string | null,
  expected: string | null | undefined
): void {
  if (expected !== undefined && expected !== null && actual !== expected) {
    throw new InlineChatDatabaseReplacedError('Inline chat database file identity changed')
  }
}

export function assertExpectedInlineChatDbCreatedAt(
  actual: number | null,
  expected: number | null | undefined
): void {
  if (expected !== undefined && expected !== null && actual !== expected) {
    throw new InlineChatDatabaseReplacedError('Inline chat database logical identity changed')
  }
}

export function assertExpectedInlineChatOpenGeneration(
  actual: string,
  expected: string | undefined
): void {
  if (expected !== undefined && actual !== expected) {
    throw new InlineChatDatabaseReplacedError('Inline chat database open generation changed')
  }
}

/** Tracks a handle's open state, physical/logical identity fences, and replacement state. */
export class InlineChatDbHandleSession {
  private lifetime = new AbortController()
  private closed = false
  private _openState: InlineChatDbOpenState
  private readonly initialFileIdentity: string | null
  private expectedDbCreatedAt: number | null
  private _fileReplaced = false

  constructor(
    readonly client: InlineChatDbWorkerCaller,
    readonly workerPathKey: string,
    initialOpenState: InlineChatDbOpenState,
    readonly now: () => number
  ) {
    this._openState = initialOpenState
    this.initialFileIdentity = initialOpenState.fileIdentity
    this.expectedDbCreatedAt = initialOpenState.dbCreatedAt
  }

  get openState(): InlineChatDbOpenState {
    return this._openState
  }

  get invalidationSignal(): AbortSignal {
    const disposed = this.client.disposalSignal
    return disposed ? AbortSignal.any([disposed, this.lifetime.signal]) : this.lifetime.signal
  }

  get fileReplaced(): boolean {
    return this._fileReplaced
  }

  isOpen(): boolean {
    return !this.closed
  }

  async close(): Promise<void> {
    if (this.closed) {
      return
    }
    this.closed = true
    this.lifetime.abort()
    await this.client.call('inlineChat', this.workerPathKey, 'close', [], undefined, {
      onlyExistingWorker: true
    })
  }

  syncOpenState(next: InlineChatDbOpenState): void {
    if (this.expectedDbCreatedAt === null && next.dbCreatedAt !== null) {
      this.expectedDbCreatedAt = next.dbCreatedAt
    }
    if (
      (this.initialFileIdentity !== null && next.fileIdentity !== this.initialFileIdentity) ||
      (this.expectedDbCreatedAt !== null && next.dbCreatedAt !== this.expectedDbCreatedAt)
    ) {
      this._fileReplaced = true
    }
    if (
      this._fileReplaced ||
      next.readOnly ||
      next.openGeneration !== this._openState.openGeneration
    ) {
      this.lifetime.abort()
      if (!this.closed && !this._fileReplaced) {
        this.lifetime = new AbortController()
      }
    }
    this._openState = next
  }

  async callFenced<T>(
    op: string,
    args: unknown[],
    nowMs: number | undefined,
    fence?: InlineChatDbGenerationFence
  ): Promise<T> {
    if (this.closed) {
      throw new Error('InlineChatDatabase is closed')
    }
    if (this._fileReplaced) {
      throw new InlineChatDatabaseReplacedError()
    }
    let sawOpenState = false
    const options: InlineChatDbWorkerCallOptions = {
      expectedFileIdentity: this.initialFileIdentity,
      ...(this.expectedDbCreatedAt !== null
        ? { expectedDbCreatedAt: this.expectedDbCreatedAt }
        : {}),
      ...(fence?.expectedOpenGeneration !== undefined
        ? { expectedOpenGeneration: fence.expectedOpenGeneration }
        : {}),
      ...(fence?.requireWritable === true ? { requireWritable: true } : {}),
      onOpenState: (openState) => {
        sawOpenState = true
        this.syncOpenState(openState)
      }
    }
    try {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: worker method returns the exact contract type for `op`.
      return (await this.client.call(
        'inlineChat',
        this.workerPathKey,
        op,
        args,
        nowMs,
        options
      )) as T
    } catch (error) {
      if (
        error instanceof InlineChatDatabaseReplacedError &&
        !sawOpenState &&
        fence?.expectedOpenGeneration === undefined
      ) {
        this._fileReplaced = true
        this.lifetime.abort()
      }
      throw error
    }
  }
}
