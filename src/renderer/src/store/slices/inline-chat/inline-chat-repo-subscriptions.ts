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
const MAX_CONCURRENT_BACKGROUND_RESOLVES = 4
const RE_RESOLVE_DEBOUNCE_MS = 120

type RepoSubscriptionRecord = {
  key: string
  hostId: ExecutionHostId
  repoCommonDirKey: string
  refCount: number
  closed: boolean
  /** `null` means filter omitted because key count exceeded the 256-key protocol cap. */
  filterKeys: Set<string> | null
  streamGeneration: number
  handle: InlineChatSubscriptionHandle | null
  abortController: AbortController | null
}

export type InlineChatCoordinatorCallbacks = {
  onEvent: (hostId: ExecutionHostId, event: InlineChatSubscriptionEvent) => void
  onResync: (hostId: ExecutionHostId, repoCommonDirKey: string) => void
  onTriggerDebouncedResolve: (resolutionKey: string) => Promise<void>
  getPriorityResolutionKey?: () => string | null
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

/** Per-store runtime coordinator holding non-serializable timers, generation counters, and live RPC streams. */
export class InlineChatStoreCoordinator {
  private readonly capabilitiesInFlight = new Map<string, Promise<InlineChatCapabilities>>()
  private readonly resolutionGenerations = new Map<string, number>()
  private readonly debouncedResolves = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly pendingResolveQueue: string[] = []
  private readonly queuedResolveKeys = new Set<string>()
  private readonly repoSubscriptions = new Map<string, RepoSubscriptionRecord>()
  private activeBackgroundResolves = 0

  constructor(private readonly callbacks: InlineChatCoordinatorCallbacks) {}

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

  nextResolutionGeneration(key: string): number {
    this.cancelPendingResolve(key)
    const next = (this.resolutionGenerations.get(key) ?? 0) + 1
    this.resolutionGenerations.set(key, next)
    return next
  }

  isLatestResolutionGeneration(key: string, generation: number): boolean {
    return this.resolutionGenerations.get(key) === generation
  }

  private cancelPendingResolve(key: string): void {
    const timer = this.debouncedResolves.get(key)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.debouncedResolves.delete(key)
    }
    if (this.queuedResolveKeys.delete(key)) {
      const idx = this.pendingResolveQueue.indexOf(key)
      if (idx !== -1) {
        this.pendingResolveQueue.splice(idx, 1)
      }
    }
  }

  dropResolutionKey(key: string): void {
    this.resolutionGenerations.delete(key)
    this.cancelPendingResolve(key)
  }

  scheduleDebouncedResolve(key: string): void {
    const existing = this.debouncedResolves.get(key)
    if (existing !== undefined) {
      clearTimeout(existing)
    }
    const timer = setTimeout(() => {
      this.debouncedResolves.delete(key)
      this.enqueueBackgroundResolve(key)
    }, RE_RESOLVE_DEBOUNCE_MS)
    this.debouncedResolves.set(key, timer)
  }

  private enqueueBackgroundResolve(key: string): void {
    if (this.queuedResolveKeys.has(key)) {
      return
    }
    this.queuedResolveKeys.add(key)
    const priorityKey = this.callbacks.getPriorityResolutionKey?.() ?? null
    if (priorityKey === key) {
      this.pendingResolveQueue.unshift(key)
    } else {
      this.pendingResolveQueue.push(key)
    }
    this.drainBackgroundResolves()
  }

  private drainBackgroundResolves(): void {
    while (
      this.activeBackgroundResolves < MAX_CONCURRENT_BACKGROUND_RESOLVES &&
      this.pendingResolveQueue.length > 0
    ) {
      const key = this.pendingResolveQueue.shift()
      if (key === undefined) {
        break
      }
      this.queuedResolveKeys.delete(key)
      this.activeBackgroundResolves += 1
      void this.callbacks
        .onTriggerDebouncedResolve(key)
        .catch(() => undefined)
        .finally(() => {
          this.activeBackgroundResolves -= 1
          this.drainBackgroundResolves()
        })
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
        onResync: () => {
          if (!record.closed && record.streamGeneration === streamGen) {
            this.callbacks.onResync(record.hostId, record.repoCommonDirKey)
          }
        },
        onError: () => {
          // Transient disconnects are handled by stream reconnect + onResync.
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
        if (this.repoSubscriptions.get(record.key) === record && record.refCount <= 0) {
          this.repoSubscriptions.delete(record.key)
        }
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

  releaseRepoSubscription(hostId: ExecutionHostId, repoCommonDirKey: string): void {
    const key = buildInlineChatRepoSubscriptionKey(hostId, repoCommonDirKey)
    const record = this.repoSubscriptions.get(key)
    if (record) {
      this.releaseRepoSubscriptionRecord(key, record)
    }
  }

  disposeAll(): void {
    for (const timer of this.debouncedResolves.values()) {
      clearTimeout(timer)
    }
    this.debouncedResolves.clear()
    this.pendingResolveQueue.length = 0
    this.queuedResolveKeys.clear()
    for (const record of this.repoSubscriptions.values()) {
      record.closed = true
      record.abortController?.abort()
      record.abortController = null
      record.handle?.unsubscribe()
      record.handle = null
    }
    this.repoSubscriptions.clear()
    this.capabilitiesInFlight.clear()
    this.resolutionGenerations.clear()
  }
}
