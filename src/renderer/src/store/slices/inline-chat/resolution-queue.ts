import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type { InlineChatThreadLiveState } from '../../../../../shared/inline-chat/inline-chat-types'
import {
  InlineChatInFlightLiveStateTracker,
  type InlineChatInFlightLiveStatePatch
} from './in-flight-live-state'
import { resolutionMatchesRepoScope } from './resolution-patches'
import type { InlineChatFileResolutionEntry } from './store-types'

const MAX_CONCURRENT_BACKGROUND_RESOLVES = 4
const RE_RESOLVE_DEBOUNCE_MS = 120

export type InlineChatLoadingInvalidationScope = {
  repoCommonDirKey: string
  remoteKeys?: readonly string[]
  refreshLoaded: boolean
}

export type InlineChatKeyResolutionState = {
  readonly latestGeneration: number
  readonly inFlightOrPending: boolean
  readonly invalidatedGeneration: number | null
}

type InFlightInvalidationBucket = {
  generation: number
  directRefreshLoaded: boolean | null
  scopes: Map<string, InlineChatLoadingInvalidationScope>
}

export type InlineChatResolutionQueueCallbacks = {
  onTriggerDebouncedResolve: (resolutionKey: string) => Promise<void>
  getPriorityResolutionKey?: () => string | null
}

/** Build the preserved stale entry when an in-flight resolve completes after a newer invalidation. */
export function buildInvalidatedResolutionEntry(
  existing: InlineChatFileResolutionEntry,
  generation: number
): InlineChatFileResolutionEntry {
  return existing.result !== null
    ? {
        ...existing,
        status: 'ready',
        error: null,
        stale: true,
        generation,
        updatedAt: Date.now()
      }
    : {
        ...existing,
        status: 'loading',
        result: null,
        error: null,
        stale: true,
        generation,
        updatedAt: Date.now()
      }
}

export function buildResolutionFailurePatch(
  resolutions: Record<string, InlineChatFileResolutionEntry>,
  resolutionQueue: InlineChatResolutionQueue,
  key: string,
  generation: number,
  error: unknown
): Record<string, InlineChatFileResolutionEntry> | null {
  const existing = resolutions[key]
  if (!existing) {
    return null
  }
  if (error instanceof Error && error.name === 'AbortError') {
    if (existing.generation !== generation) {
      return null
    }
    if (existing.result === null && existing.status === 'loading') {
      resolutionQueue.dropResolutionKey(key)
      const next = { ...resolutions }
      delete next[key]
      return next
    }
    return null
  }
  const message = error instanceof Error ? error.message : String(error)
  return {
    ...resolutions,
    [key]: {
      ...existing,
      status: 'error',
      error: message,
      stale: true,
      generation,
      updatedAt: Date.now()
    }
  }
}

/**
 * Per-store resolution lifecycle queue tracking request generations, invalidations received while
 * cold or cached loads are in flight, and a concurrency-capped debounced background re-resolve queue.
 */
export class InlineChatResolutionQueue {
  private readonly resolutionGenerations = new Map<string, number>()
  private readonly inFlightGenerations = new Map<string, number>()
  private readonly loadingInvalidations = new Map<string, InFlightInvalidationBucket>()
  private readonly inFlightLiveStates = new InlineChatInFlightLiveStateTracker()
  private readonly lastInvalidatedGeneration = new Map<string, number>()
  private readonly debouncedResolves = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly pendingResolveQueue: string[] = []
  private readonly queuedResolveKeys = new Set<string>()
  private activeBackgroundResolves = 0

  constructor(private readonly callbacks: InlineChatResolutionQueueCallbacks) {}

  nextResolutionGeneration(key: string): number {
    this.cancelPendingResolve(key)
    this.loadingInvalidations.delete(key)
    this.inFlightLiveStates.clear(key)
    this.lastInvalidatedGeneration.delete(key)
    const next = (this.resolutionGenerations.get(key) ?? 0) + 1
    this.resolutionGenerations.set(key, next)
    this.inFlightGenerations.set(key, next)
    return next
  }

  finishResolutionGeneration(key: string, generation: number): void {
    if (this.inFlightGenerations.get(key) === generation) {
      this.inFlightGenerations.delete(key)
    }
  }

  clearInvalidationForGeneration(key: string, generation: number): void {
    const bucket = this.loadingInvalidations.get(key)
    if (bucket?.generation === generation) {
      this.loadingInvalidations.delete(key)
    }
    this.inFlightLiveStates.clearForGeneration(key, generation)
  }

  recordInFlightLiveState(
    hostId: ExecutionHostId,
    patch: { anchorId: string; threadId: string; liveState: InlineChatThreadLiveState }
  ): void {
    this.inFlightLiveStates.record(this.inFlightGenerations, hostId, patch)
  }

  consumeInFlightLiveStates(
    key: string,
    generation: number
  ): readonly InlineChatInFlightLiveStatePatch[] {
    return this.inFlightLiveStates.consume(key, generation)
  }

  isLatestResolutionGeneration(key: string, generation: number): boolean {
    return this.resolutionGenerations.get(key) === generation
  }

  isResolutionInFlight(key: string, generation?: number): boolean {
    const active = this.inFlightGenerations.get(key)
    return generation === undefined ? active !== undefined : active === generation
  }

  getKeyResolutionState(key: string): InlineChatKeyResolutionState {
    return {
      latestGeneration: this.resolutionGenerations.get(key) ?? 0,
      inFlightOrPending:
        this.inFlightGenerations.has(key) ||
        this.debouncedResolves.has(key) ||
        this.queuedResolveKeys.has(key),
      invalidatedGeneration: this.lastInvalidatedGeneration.get(key) ?? null
    }
  }

  private ensureInFlightBucket(key: string, generation: number): InFlightInvalidationBucket | null {
    if (this.inFlightGenerations.get(key) !== generation) {
      return null
    }
    let bucket = this.loadingInvalidations.get(key)
    if (!bucket || bucket.generation !== generation) {
      bucket = { generation, directRefreshLoaded: null, scopes: new Map() }
      this.loadingInvalidations.set(key, bucket)
    }
    return bucket
  }

  recordLoadingInvalidation(
    key: string,
    generation: number,
    scope: InlineChatLoadingInvalidationScope
  ): void {
    const bucket = this.ensureInFlightBucket(key, generation)
    if (!bucket) {
      return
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

  recordDirectInFlightInvalidation(key: string, generation: number, refreshLoaded: boolean): void {
    const bucket = this.ensureInFlightBucket(key, generation)
    if (!bucket) {
      return
    }
    bucket.directRefreshLoaded = (bucket.directRefreshLoaded ?? false) || refreshLoaded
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
    let stale = bucket.directRefreshLoaded !== null
    let refreshLoaded = bucket.directRefreshLoaded === true
    for (const scope of bucket.scopes.values()) {
      if (resolutionMatchesRepoScope(entry, hostId, scope.repoCommonDirKey, scope.remoteKeys)) {
        stale = true
        if (scope.refreshLoaded) {
          refreshLoaded = true
        }
      }
    }
    if (stale) {
      this.lastInvalidatedGeneration.set(entry.key, generation)
    }
    return { stale, refreshLoaded }
  }

  dropResolutionKey(key: string): void {
    this.resolutionGenerations.delete(key)
    this.inFlightGenerations.delete(key)
    this.loadingInvalidations.delete(key)
    this.inFlightLiveStates.clear(key)
    this.lastInvalidatedGeneration.delete(key)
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
