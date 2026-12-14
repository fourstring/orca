// Main-thread client for the inline-chat DB worker: started lazily on first use, serialized FIFO,
// and released when idle. All inline-chat SQLite access and read-only domain-DB lookups cross here.
import {
  currentWorkerEntryLayout,
  resolveWorkerThreadEntryPath
} from '../../worker-threads/worker-thread-entry-path'
import { WorkerThreadRequestQueue } from '../../worker-threads/worker-thread-request-queue'
import { spawnWorkerThread } from '../../worker-threads/worker-thread-spawn'
import type {
  WorkerRequestTransport,
  WorkerThreadFactory
} from '../../worker-threads/worker-thread-transport'
import {
  InlineChatDatabaseReadOnlyError,
  InlineChatDatabaseReplacedError,
  type InlineChatDbWorkerOpenIfExistsOptions,
  type InlineChatDbWorkerOpenOptions
} from '../inline-chat-database-types'
import {
  InlineChatDatabaseHandle,
  type InlineChatDbWorkerCallOptions
} from './inline-chat-db-worker-handle'
import {
  INLINE_CHAT_DB_READ_ONLY_ERROR_CODE,
  INLINE_CHAT_DB_REPLACED_ERROR_CODE,
  type DomainForgottenChatTombstonesReadResult,
  type DomainProviderHandleReadResult,
  type DomainReadOp,
  type DomainSessionMetadataReadResult,
  type InlineChatDbOpenState,
  type InlineChatDbStoreName,
  type InlineChatDbWorkerRequest,
  type InlineChatDbWorkerResponse
} from './inline-chat-db-worker-protocol'

export { InlineChatDatabaseHandle } from './inline-chat-db-worker-handle'

const WORKER_ENTRY_FILENAME = 'inline-chat-db-worker-entry.js'
const OPERATION_TIMEOUT_MS = 10_000
const IDLE_TEARDOWN_MS = 60_000
const MAX_QUEUED_CALLS = 500
const DEFAULT_RETIREMENT_WAIT_MS = 2_000

let memoryHandleSeq = 0

function spawnInlineChatDbWorker(): WorkerRequestTransport {
  return spawnWorkerThread(
    resolveWorkerThreadEntryPath(currentWorkerEntryLayout(__dirname), WORKER_ENTRY_FILENAME),
    { name: 'orca-inline-chat-db' }
  )
}

export class InlineChatDbWorkerClient {
  private disposed = false
  private readonly queue: WorkerThreadRequestQueue<
    InlineChatDbWorkerRequest,
    InlineChatDbWorkerResponse
  >

  constructor(
    factory: WorkerThreadFactory = spawnInlineChatDbWorker,
    private readonly timeoutMs = OPERATION_TIMEOUT_MS,
    idleTeardownMs = IDLE_TEARDOWN_MS
  ) {
    this.queue = new WorkerThreadRequestQueue({
      factory,
      idleTeardownMs,
      maxConsecutiveDeaths: 2,
      queueCap: {
        maxQueuedCalls: MAX_QUEUED_CALLS,
        describeFull: (request) => `too many waiting calls, ${request.store}.${request.op} refused`
      },
      // A timed-out SQLite transaction can still hold locks; never start a second worker beside it.
      awaitRetirement: true,
      createUnavailableError: (message) => new Error(message),
      describeTimeout: (ms) => `the inline-chat DB worker timed out after ${ms}ms`,
      describeExit: (code) => `the inline-chat DB worker exited with code ${code}`,
      describeCrashLoop: (lastError) =>
        `the inline-chat DB worker crashed repeatedly: ${lastError}`,
      onUnavailable: (error) => console.warn('[inline-chat] DB worker unavailable:', error)
    })
  }

  async call(
    store: InlineChatDbStoreName,
    path: string,
    op: string,
    args: unknown[],
    nowMs?: number,
    options?: InlineChatDbWorkerCallOptions
  ): Promise<unknown> {
    const onlyExistingWorker = options?.onlyExistingWorker === true
    let response: InlineChatDbWorkerResponse
    try {
      response = await this.queue.dispatch(
        (id) => ({
          id,
          store,
          path,
          op,
          args,
          ...(nowMs !== undefined ? { nowMs } : {}),
          ...(options?.createIfMissing !== undefined
            ? { createIfMissing: options.createIfMissing }
            : {}),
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
        }),
        this.timeoutMs,
        undefined,
        undefined,
        false,
        onlyExistingWorker
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (
        onlyExistingWorker &&
        (message === 'Worker is not running' || message === 'Worker request queue disposed')
      ) {
        return undefined
      }
      throw new Error(`The inline-chat DB worker didn't answer ${store}.${op}: ${message}`)
    }
    if (response.openState) {
      options?.onOpenState?.(response.openState)
    }
    if (response.ok) {
      return response.value
    }
    if (response.code === INLINE_CHAT_DB_READ_ONLY_ERROR_CODE) {
      throw new InlineChatDatabaseReadOnlyError(response.error)
    }
    if (response.code === INLINE_CHAT_DB_REPLACED_ERROR_CODE) {
      throw new InlineChatDatabaseReplacedError(response.error)
    }
    throw new Error(response.error)
  }

  async openDatabase(
    dbPath: string,
    options: InlineChatDbWorkerOpenOptions = {}
  ): Promise<InlineChatDatabaseHandle> {
    const now = options.now ?? Date.now
    const workerPathKey = dbPath === ':memory:' ? `:memory:#${++memoryHandleSeq}` : dbPath
    const opened = await this.call('inlineChat', workerPathKey, 'open', [], now(), {
      createIfMissing: options.fileMustExist !== true,
      ...(options.expectedDbCreatedAt !== undefined
        ? { expectedDbCreatedAt: options.expectedDbCreatedAt }
        : {})
    })
    if (opened === null) {
      throw new InlineChatDatabaseReplacedError('Inline chat database file does not exist')
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: worker `inlineChat.open` returns InlineChatDbOpenState | null.
    const openState = opened as InlineChatDbOpenState
    return new InlineChatDatabaseHandle(this, dbPath, workerPathKey, openState, now)
  }

  /** Opens an existing DB without creating a new file; returns null ONLY on confirmed ENOENT. */
  async openDatabaseIfExists(
    dbPath: string,
    options: InlineChatDbWorkerOpenIfExistsOptions = {}
  ): Promise<InlineChatDatabaseHandle | null> {
    const now = options.now ?? Date.now
    const workerPathKey = dbPath === ':memory:' ? `:memory:#${++memoryHandleSeq}` : dbPath
    const opened = await this.call('inlineChat', workerPathKey, 'open', [], now(), {
      createIfMissing: false,
      ...(options.expectedFileIdentity !== undefined
        ? { expectedFileIdentity: options.expectedFileIdentity }
        : {}),
      ...(options.expectedDbCreatedAt !== undefined
        ? { expectedDbCreatedAt: options.expectedDbCreatedAt }
        : {})
    })
    if (opened === null) {
      return null
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: worker `inlineChat.open` returns InlineChatDbOpenState | null.
    const openState = opened as InlineChatDbOpenState
    return new InlineChatDatabaseHandle(this, dbPath, workerPathKey, openState, now)
  }

  readDomainSessionMetadata(
    domainDbPath: string,
    sessionIds: readonly string[],
    missingProviders: readonly string[]
  ): Promise<DomainSessionMetadataReadResult> {
    return this.callDomainRead<DomainSessionMetadataReadResult>(
      domainDbPath,
      'readSessionMetadata',
      [[...sessionIds], [...missingProviders]]
    )
  }

  readDomainForgottenChatTombstones(
    domainDbPath: string,
    sessionIds: readonly string[]
  ): Promise<DomainForgottenChatTombstonesReadResult> {
    return this.callDomainRead<DomainForgottenChatTombstonesReadResult>(
      domainDbPath,
      'readForgottenChatTombstones',
      [[...sessionIds]]
    )
  }

  readDomainProviderHandleRows(domainDbPath: string): Promise<DomainProviderHandleReadResult> {
    return this.callDomainRead<DomainProviderHandleReadResult>(
      domainDbPath,
      'readProviderHandleRows',
      []
    )
  }

  isRetiring(): boolean {
    return this.queue.isRetiring
  }

  async waitForRetirement(timeoutMs = DEFAULT_RETIREMENT_WAIT_MS): Promise<boolean> {
    if (this.disposed) {
      return false
    }
    if (!this.queue.isRetiring) {
      return true
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        this.queue.retired().then(
          () => !this.disposed,
          () => false
        ),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs))
          timer.unref?.()
        })
      ])
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer)
      }
    }
  }

  retired(): Promise<void> {
    return this.queue.retired()
  }

  dispose(): void {
    this.disposed = true
    this.queue.dispose()
  }

  private callDomainRead<T>(domainDbPath: string, op: DomainReadOp, args: unknown[]): Promise<T> {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: worker `domainRead.<op>` returns the contract type for `op`.
    return this.call('domainRead', domainDbPath, op, args) as Promise<T>
  }
}

let sharedWorkerFactory: WorkerThreadFactory | null = null
let sharedClient: InlineChatDbWorkerClient | null = null
let sharedClientDisposed = false
let sharedDisposalPromise: Promise<void> | null = null

export function isSharedInlineChatDbWorkerClientDisposed(): boolean {
  return sharedClientDisposed
}

export function getSharedInlineChatDbWorkerClient(): InlineChatDbWorkerClient {
  if (sharedClientDisposed) {
    throw new Error('Shared inline-chat DB worker client is disposed')
  }
  sharedClient ??= new InlineChatDbWorkerClient(sharedWorkerFactory ?? spawnInlineChatDbWorker)
  return sharedClient
}

/** Explicit re-initialization seam for tests or controlled host restarts after disposal. */
export function resetSharedInlineChatDbWorkerClient(): void {
  sharedClient?.dispose()
  sharedClient = null
  sharedClientDisposed = false
  sharedDisposalPromise = null
}

/** Replaces the shared worker transport factory (used by tests to plug in an in-process worker). */
export function setSharedInlineChatDbWorkerFactory(factory: WorkerThreadFactory | null): void {
  resetSharedInlineChatDbWorkerClient()
  sharedWorkerFactory = factory
}

export function disposeSharedInlineChatDbWorkerClient(): Promise<void> {
  sharedClientDisposed = true
  if (sharedDisposalPromise) {
    return sharedDisposalPromise
  }
  const client = sharedClient
  sharedClient = null
  if (!client) {
    return Promise.resolve()
  }
  client.dispose()
  const retiring = client
    .retired()
    .catch(() => {})
    .finally(() => {
      if (sharedDisposalPromise === retiring) {
        sharedDisposalPromise = null
      }
    })
  sharedDisposalPromise = retiring
  return retiring
}
