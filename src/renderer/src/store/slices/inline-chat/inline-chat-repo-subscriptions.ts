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
import type { InlineChatFileResolutionEntry } from './inline-chat-store-types'

export const MAX_INLINE_CHAT_RESOLUTION_ENTRIES = 256
const RE_RESOLVE_DEBOUNCE_MS = 120

type RepoSubscriptionRecord = {
  key: string
  hostId: ExecutionHostId
  repoCommonDirKey: string
  refCount: number
  closed: boolean
  handle: InlineChatSubscriptionHandle | null
  abortController: AbortController
}

export type InlineChatCoordinatorCallbacks = {
  onEvent: (hostId: ExecutionHostId, event: InlineChatSubscriptionEvent) => void
  onResync: (hostId: ExecutionHostId, repoCommonDirKey: string) => void
  onTriggerDebouncedResolve: (resolutionKey: string) => void
}

/** Per-store runtime coordinator holding non-serializable timers, generation counters, and live RPC streams. */
export class InlineChatStoreCoordinator {
  private readonly capabilitiesInFlight = new Map<string, Promise<InlineChatCapabilities>>()
  private readonly resolutionGenerations = new Map<string, number>()
  private readonly debouncedResolves = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly repoSubscriptions = new Map<string, RepoSubscriptionRecord>()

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
    const next = (this.resolutionGenerations.get(key) ?? 0) + 1
    this.resolutionGenerations.set(key, next)
    return next
  }

  isLatestResolutionGeneration(key: string, generation: number): boolean {
    return this.resolutionGenerations.get(key) === generation
  }

  dropResolutionKey(key: string): void {
    this.resolutionGenerations.delete(key)
    const timer = this.debouncedResolves.get(key)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.debouncedResolves.delete(key)
    }
  }

  scheduleDebouncedResolve(key: string): void {
    const existing = this.debouncedResolves.get(key)
    if (existing !== undefined) {
      clearTimeout(existing)
    }
    const timer = setTimeout(() => {
      this.debouncedResolves.delete(key)
      this.callbacks.onTriggerDebouncedResolve(key)
    }, RE_RESOLVE_DEBOUNCE_MS)
    this.debouncedResolves.set(key, timer)
  }

  ensureRepoSubscribed(
    hostId: ExecutionHostId,
    repoCommonDirKey: string,
    remoteKeys: readonly string[]
  ): () => void {
    const key = buildInlineChatRepoSubscriptionKey(hostId, repoCommonDirKey)
    const existing = this.repoSubscriptions.get(key)
    if (existing) {
      existing.refCount += 1
    } else {
      const abortController = new AbortController()
      const record: RepoSubscriptionRecord = {
        key,
        hostId,
        repoCommonDirKey,
        refCount: 1,
        closed: false,
        handle: null,
        abortController
      }
      this.repoSubscriptions.set(key, record)
      const filterKeys = Array.from(
        new Set([repoCommonDirKey, ...remoteKeys].filter((entry) => entry.length > 0))
      )
      void subscribeInlineChatEvents(
        { repoCommonDirKeys: filterKeys },
        {
          onEvent: (event) => {
            if (!record.closed) {
              this.callbacks.onEvent(hostId, event)
            }
          },
          onResync: () => {
            if (!record.closed) {
              this.callbacks.onResync(hostId, repoCommonDirKey)
            }
          },
          onError: () => {
            // Transient disconnects are handled by stream reconnect + onResync.
          }
        },
        hostId,
        {
          signal: abortController.signal,
          reconnect: true,
          retryInitialConnect: true
        }
      )
        .then((handle) => {
          if (record.closed) {
            handle.unsubscribe()
            return
          }
          record.handle = handle
        })
        .catch(() => {
          if (this.repoSubscriptions.get(key) === record && record.refCount <= 0) {
            this.repoSubscriptions.delete(key)
          }
        })
    }

    let released = false
    return () => {
      if (released) {
        return
      }
      released = true
      this.releaseRepoSubscription(hostId, repoCommonDirKey)
    }
  }

  releaseRepoSubscription(hostId: ExecutionHostId, repoCommonDirKey: string): void {
    const key = buildInlineChatRepoSubscriptionKey(hostId, repoCommonDirKey)
    const record = this.repoSubscriptions.get(key)
    if (!record) {
      return
    }
    record.refCount -= 1
    if (record.refCount > 0) {
      return
    }
    record.closed = true
    this.repoSubscriptions.delete(key)
    record.abortController.abort()
    record.handle?.unsubscribe()
    record.handle = null
  }

  disposeAll(): void {
    for (const timer of this.debouncedResolves.values()) {
      clearTimeout(timer)
    }
    this.debouncedResolves.clear()
    for (const record of this.repoSubscriptions.values()) {
      record.closed = true
      record.abortController.abort()
      record.handle?.unsubscribe()
      record.handle = null
    }
    this.repoSubscriptions.clear()
    this.capabilitiesInFlight.clear()
    this.resolutionGenerations.clear()
  }
}

/** Trim the oldest non-protected entries if the resolution cache ever exceeds `MAX_INLINE_CHAT_RESOLUTION_ENTRIES`. */
export function trimResolutionCache(
  resolutions: Record<string, InlineChatFileResolutionEntry>,
  protectedKeys: ReadonlySet<string>,
  onEvicted: (key: string) => void
): Record<string, InlineChatFileResolutionEntry> {
  const keys = Object.keys(resolutions)
  if (keys.length <= MAX_INLINE_CHAT_RESOLUTION_ENTRIES) {
    return resolutions
  }
  const excess = keys.length - MAX_INLINE_CHAT_RESOLUTION_ENTRIES
  const evictable = keys
    .filter((key) => !protectedKeys.has(key))
    .sort((left, right) => resolutions[left].updatedAt - resolutions[right].updatedAt)
  if (evictable.length === 0) {
    return resolutions
  }
  const next = { ...resolutions }
  const count = Math.min(excess, evictable.length)
  for (let index = 0; index < count; index += 1) {
    const key = evictable[index]
    delete next[key]
    onEvicted(key)
  }
  return next
}
