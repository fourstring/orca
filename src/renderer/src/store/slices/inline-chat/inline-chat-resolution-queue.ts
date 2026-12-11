import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import { resolutionMatchesRepoScope } from './inline-chat-resolution-patches'
import type { InlineChatFileResolutionEntry } from './inline-chat-store-types'

const MAX_CONCURRENT_BACKGROUND_RESOLVES = 4
const RE_RESOLVE_DEBOUNCE_MS = 120

export type InlineChatLoadingInvalidationScope = {
  repoCommonDirKey: string
  remoteKeys?: readonly string[]
  refreshLoaded: boolean
}

type LoadingInvalidationBucket = {
  generation: number
  scopes: Map<string, InlineChatLoadingInvalidationScope>
}

export type InlineChatResolutionQueueCallbacks = {
  onTriggerDebouncedResolve: (resolutionKey: string) => Promise<void>
  getPriorityResolutionKey?: () => string | null
}

/**
 * Per-store resolution lifecycle queue tracking request generations, invalidations received while
 * initial loads are in flight, and a concurrency-capped debounced background re-resolve queue.
 */
export class InlineChatResolutionQueue {
  private readonly resolutionGenerations = new Map<string, number>()
  private readonly loadingInvalidations = new Map<string, LoadingInvalidationBucket>()
  private readonly debouncedResolves = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly pendingResolveQueue: string[] = []
  private readonly queuedResolveKeys = new Set<string>()
  private activeBackgroundResolves = 0

  constructor(private readonly callbacks: InlineChatResolutionQueueCallbacks) {}

  nextResolutionGeneration(key: string): number {
    this.cancelPendingResolve(key)
    this.loadingInvalidations.delete(key)
    const next = (this.resolutionGenerations.get(key) ?? 0) + 1
    this.resolutionGenerations.set(key, next)
    return next
  }

  isLatestResolutionGeneration(key: string, generation: number): boolean {
    return this.resolutionGenerations.get(key) === generation
  }

  recordLoadingInvalidation(
    key: string,
    generation: number,
    scope: InlineChatLoadingInvalidationScope
  ): void {
    if (this.resolutionGenerations.get(key) !== generation) {
      return
    }
    let bucket = this.loadingInvalidations.get(key)
    if (!bucket || bucket.generation !== generation) {
      bucket = { generation, scopes: new Map() }
      this.loadingInvalidations.set(key, bucket)
    }
    const existing = bucket.scopes.get(scope.repoCommonDirKey)
    if (!existing) {
      bucket.scopes.set(scope.repoCommonDirKey, {
        repoCommonDirKey: scope.repoCommonDirKey,
        ...(scope.remoteKeys && scope.remoteKeys.length > 0
          ? { remoteKeys: [...scope.remoteKeys] }
          : {}),
        refreshLoaded: scope.refreshLoaded
      })
      return
    }
    const mergedRemotes =
      existing.remoteKeys || scope.remoteKeys
        ? Array.from(new Set([...(existing.remoteKeys ?? []), ...(scope.remoteKeys ?? [])]))
        : undefined
    bucket.scopes.set(scope.repoCommonDirKey, {
      repoCommonDirKey: scope.repoCommonDirKey,
      ...(mergedRemotes && mergedRemotes.length > 0 ? { remoteKeys: mergedRemotes } : {}),
      refreshLoaded: existing.refreshLoaded || scope.refreshLoaded
    })
  }

  consumeMatchingLoadingInvalidation(
    entry: InlineChatFileResolutionEntry,
    hostId: ExecutionHostId,
    generation: number
  ): { stale: boolean; refreshLoaded: boolean } {
    const bucket = this.loadingInvalidations.get(entry.key)
    if (!bucket) {
      return { stale: false, refreshLoaded: false }
    }
    this.loadingInvalidations.delete(entry.key)
    if (bucket.generation !== generation) {
      return { stale: false, refreshLoaded: false }
    }
    let stale = false
    let refreshLoaded = false
    for (const scope of bucket.scopes.values()) {
      if (resolutionMatchesRepoScope(entry, hostId, scope.repoCommonDirKey, scope.remoteKeys)) {
        stale = true
        if (scope.refreshLoaded) {
          refreshLoaded = true
        }
      }
    }
    return { stale, refreshLoaded }
  }

  dropResolutionKey(key: string): void {
    this.resolutionGenerations.delete(key)
    this.loadingInvalidations.delete(key)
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
}
