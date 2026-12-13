import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type {
  InlineChatCapabilities,
  InlineChatSubscriptionEvent
} from '../../../../../shared/inline-chat/inline-chat-types'
import {
  subscribeInlineChatEvents,
  type InlineChatSubscriptionHandle
} from '@/runtime/inline-chat/inline-chat-rpc-client'
import { buildInlineChatRepoSubscriptionKey } from './inline-chat-store-keys'

const MAX_INLINE_CHAT_SUBSCRIPTION_KEYS = 256

type RepoSubscriptionRecord = {
  key: string
  hostId: ExecutionHostId
  repoCommonDirKey: string
  refCount: number
  closed: boolean
  /** `null` means filter omitted because key count exceeded the 256-key protocol cap. */
  filterKeys: Set<string> | null
  streamGeneration: number
  readyCount: number
  handle: InlineChatSubscriptionHandle | null
  abortController: AbortController | null
}

export type InlineChatSubscriptionResyncReason = 'initial' | 'reconnect'

export type InlineChatSubscriptionCoordinatorCallbacks = {
  onEvent: (hostId: ExecutionHostId, event: InlineChatSubscriptionEvent) => void
  onResync: (
    hostId: ExecutionHostId,
    repoCommonDirKey: string,
    reason?: InlineChatSubscriptionResyncReason
  ) => void
}

function buildFilterKeySet(
  repoCommonDirKey: string,
  remoteKeys: readonly string[]
): Set<string> | null {
  const keys = new Set<string>()
  if (repoCommonDirKey.length > 0) {
    keys.add(repoCommonDirKey)
  }
  for (const remoteKey of remoteKeys) {
    if (remoteKey.length > 0) {
      keys.add(remoteKey)
    }
  }
  return keys.size > MAX_INLINE_CHAT_SUBSCRIPTION_KEYS ? null : keys
}

/** Per-store coordinator holding in-flight capability requests and ref-counted repo event streams. */
export class InlineChatRepoSubscriptions {
  private readonly capabilitiesInFlight = new Map<string, Promise<InlineChatCapabilities>>()
  private readonly repoSubscriptions = new Map<string, RepoSubscriptionRecord>()

  constructor(private readonly callbacks: InlineChatSubscriptionCoordinatorCallbacks) {}

  getInFlightCapabilities(hostId: ExecutionHostId): Promise<InlineChatCapabilities> | undefined {
    return this.capabilitiesInFlight.get(hostId)
  }

  setInFlightCapabilities(hostId: ExecutionHostId, promise: Promise<InlineChatCapabilities>): void {
    this.capabilitiesInFlight.set(hostId, promise)
  }

  clearInFlightCapabilities(
    hostId: ExecutionHostId,
    promise: Promise<InlineChatCapabilities>
  ): void {
    if (this.capabilitiesInFlight.get(hostId) === promise) {
      this.capabilitiesInFlight.delete(hostId)
    }
  }

  private evictDeadStreamRecord(record: RepoSubscriptionRecord, streamGen: number): void {
    if (record.closed || record.streamGeneration !== streamGen) {
      return
    }
    record.closed = true
    record.handle = null
    record.abortController = null
    if (this.repoSubscriptions.get(record.key) === record) {
      this.repoSubscriptions.delete(record.key)
    }
  }

  private openStreamForRecord(record: RepoSubscriptionRecord): void {
    record.streamGeneration += 1
    const streamGen = record.streamGeneration
    record.abortController?.abort()
    record.handle?.unsubscribe()
    record.handle = null

    const abortController = new AbortController()
    record.abortController = abortController
    const params =
      record.filterKeys !== null && record.filterKeys.size > 0
        ? { repoCommonDirKeys: Array.from(record.filterKeys) }
        : {}

    void subscribeInlineChatEvents(
      params,
      {
        onEvent: (event) => {
          if (!record.closed && record.streamGeneration === streamGen) {
            this.callbacks.onEvent(record.hostId, event)
          }
        },
        // Covers initial subscribe, filter expansion, and reconnect gaps in one debounced resync.
        onReady: () => {
          if (!record.closed && record.streamGeneration === streamGen) {
            const reason: InlineChatSubscriptionResyncReason =
              record.readyCount === 0 && streamGen === 1 ? 'initial' : 'reconnect'
            record.readyCount += 1
            this.callbacks.onResync(record.hostId, record.repoCommonDirKey, reason)
          }
        },
        onError: () => {
          // Transient disconnects are handled by stream reconnect + onReady resync.
        },
        onClose: () => {
          this.evictDeadStreamRecord(record, streamGen)
        }
      },
      record.hostId,
      {
        signal: abortController.signal,
        reconnect: true,
        retryInitialConnect: true
      }
    )
      .then((handle) => {
        if (record.closed || record.streamGeneration !== streamGen) {
          handle.unsubscribe()
          return
        }
        record.handle = handle
      })
      .catch(() => {
        this.evictDeadStreamRecord(record, streamGen)
      })
  }

  ensureRepoSubscribed(
    hostId: ExecutionHostId,
    repoCommonDirKey: string,
    remoteKeys: readonly string[]
  ): () => void {
    const key = buildInlineChatRepoSubscriptionKey(hostId, repoCommonDirKey)
    let record = this.repoSubscriptions.get(key)
    if (record) {
      record.refCount += 1
      if (record.filterKeys !== null && remoteKeys.length > 0) {
        let expanded = false
        for (const remoteKey of remoteKeys) {
          if (remoteKey.length > 0 && !record.filterKeys.has(remoteKey)) {
            record.filterKeys.add(remoteKey)
            expanded = true
          }
        }
        if (expanded) {
          if (record.filterKeys.size > MAX_INLINE_CHAT_SUBSCRIPTION_KEYS) {
            record.filterKeys = null
          }
          this.openStreamForRecord(record)
        }
      }
    } else {
      record = {
        key,
        hostId,
        repoCommonDirKey,
        refCount: 1,
        closed: false,
        filterKeys: buildFilterKeySet(repoCommonDirKey, remoteKeys),
        streamGeneration: 0,
        readyCount: 0,
        handle: null,
        abortController: null
      }
      this.repoSubscriptions.set(key, record)
      this.openStreamForRecord(record)
    }

    const boundRecord = record
    let released = false
    return () => {
      if (released) {
        return
      }
      released = true
      this.releaseRepoSubscriptionRecord(key, boundRecord)
    }
  }

  private releaseRepoSubscriptionRecord(key: string, record: RepoSubscriptionRecord): void {
    if (this.repoSubscriptions.get(key) !== record || record.closed) {
      return
    }
    record.refCount -= 1
    if (record.refCount > 0) {
      return
    }
    record.closed = true
    this.repoSubscriptions.delete(key)
    record.abortController?.abort()
    record.abortController = null
    record.handle?.unsubscribe()
    record.handle = null
  }
}
