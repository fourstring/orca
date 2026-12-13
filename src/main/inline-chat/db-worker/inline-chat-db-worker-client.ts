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
  type InlineChatDatabaseOpenOptions
} from '../inline-chat-database-types'
import { InlineChatDatabaseHandle } from './inline-chat-db-worker-handle'
import {
  INLINE_CHAT_DB_READ_ONLY_ERROR_CODE,
  type DomainForgottenChatTombstonesReadResult,
  type DomainProviderHandleReadResult,
  type DomainReadOp,
  type DomainSessionMetadataReadResult,
  type InlineChatDbOpenResult,
  type InlineChatDbStoreName,
  type InlineChatDbWorkerRequest,
  type InlineChatDbWorkerResponse
} from './inline-chat-db-worker-protocol'

export { InlineChatDatabaseHandle } from './inline-chat-db-worker-handle'

const WORKER_ENTRY_FILENAME = 'inline-chat-db-worker-entry.js'
const OPERATION_TIMEOUT_MS = 10_000
const IDLE_TEARDOWN_MS = 60_000
const MAX_QUEUED_CALLS = 500

let memoryHandleSeq = 0

function spawnInlineChatDbWorker(): WorkerRequestTransport {
  return spawnWorkerThread(
    resolveWorkerThreadEntryPath(currentWorkerEntryLayout(__dirname), WORKER_ENTRY_FILENAME),
    { name: 'orca-inline-chat-db' }
  )
}

export class InlineChatDbWorkerClient {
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
    options?: { onlyExistingWorker?: boolean }
  ): Promise<unknown> {
    const onlyExistingWorker = options?.onlyExistingWorker === true
    let response: InlineChatDbWorkerResponse
    try {
      response = await this.queue.dispatch(
        (id) =>
          nowMs === undefined
            ? { id, store, path, op, args }
            : { id, store, path, op, args, nowMs },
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
    if (response.ok) {
      return response.value
    }
    if (response.code === INLINE_CHAT_DB_READ_ONLY_ERROR_CODE) {
      throw new InlineChatDatabaseReadOnlyError(response.error)
    }
    throw new Error(response.error)
  }

  async openDatabase(
    dbPath: string,
    options: InlineChatDatabaseOpenOptions = {}
  ): Promise<InlineChatDatabaseHandle> {
    const now = options.now ?? Date.now
    const workerPathKey = dbPath === ':memory:' ? `:memory:#${++memoryHandleSeq}` : dbPath
    const opened = await this.call('inlineChat', workerPathKey, 'open', [], now())
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: worker `inlineChat.open` returns InlineChatDbOpenResult.
    const { readOnly } = opened as InlineChatDbOpenResult
    return new InlineChatDatabaseHandle(this, dbPath, workerPathKey, readOnly, now)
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

  retired(): Promise<void> {
    return this.queue.retired()
  }

  dispose(): void {
    this.queue.dispose()
  }

  private callDomainRead<T>(domainDbPath: string, op: DomainReadOp, args: unknown[]): Promise<T> {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: worker `domainRead.<op>` returns the contract type for `op`.
    return this.call('domainRead', domainDbPath, op, args) as Promise<T>
  }
}

let sharedWorkerFactory: WorkerThreadFactory | null = null
let sharedClient: InlineChatDbWorkerClient | null = null

export function getSharedInlineChatDbWorkerClient(): InlineChatDbWorkerClient {
  sharedClient ??= new InlineChatDbWorkerClient(sharedWorkerFactory ?? spawnInlineChatDbWorker)
  return sharedClient
}

/** Replaces the shared worker transport factory (used by tests to plug in an in-process worker). */
export function setSharedInlineChatDbWorkerFactory(factory: WorkerThreadFactory | null): void {
  sharedClient?.dispose()
  sharedClient = null
  sharedWorkerFactory = factory
}

export async function disposeSharedInlineChatDbWorkerClient(): Promise<void> {
  const client = sharedClient
  sharedClient = null
  if (!client) {
    return
  }
  client.dispose()
  await client.retired().catch(() => {})
}
