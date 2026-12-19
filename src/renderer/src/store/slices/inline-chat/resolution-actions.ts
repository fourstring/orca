import type { StateCreator } from 'zustand'
import { resolveInlineChatsForFile } from '@/runtime/inline-chat/inline-chat-rpc-client'
import {
  normalizeInlineChatWorktreeSelector,
  resolveInlineChatRpcTarget
} from '@/runtime/inline-chat/inline-chat-rpc-target'
import { unwrapAppStoreAction } from '../../action-unwrap'
import type { AppState } from '../../types'
import { applyThreadLiveStatePatchesToResult } from './in-flight-live-state'
import {
  buildInvalidatedResolutionEntry,
  buildResolutionFailurePatch,
  type InlineChatKeyResolutionState,
  type InlineChatResolutionQueue
} from './resolution-queue'
import { resolutionMatchesRepoScope } from './resolution-patches'
import { resolveInlineChatStoreHostId, trimInlineChatResolutionCache } from './slice-commit'
import { buildInlineChatFileResolutionKey, normalizeInlineChatFileKeyPath } from './store-keys'
import type {
  InlineChatFileResolutionEntry,
  InlineChatFileResolutionRequest,
  InlineChatSlice
} from './store-types'
import { syncWindowFromResolvedResult } from './window-sync'

type InlineChatSet = Parameters<StateCreator<AppState, [], [], InlineChatSlice>>[0]

type InlineChatResolutionActions = Pick<
  InlineChatSlice,
  | 'resolveInlineChatFile'
  | 'invalidateInlineChatRepo'
  | 'invalidateInlineChatWorktree'
  | 'evictInlineChatFileResolution'
  | 'evictInlineChatWorktreeResolutions'
>

const resolutionQueueByResolveFn = new WeakMap<
  InlineChatSlice['resolveInlineChatFile'],
  InlineChatResolutionQueue
>()

export function getInlineChatStoreResolutionState(
  resolveFn: InlineChatSlice['resolveInlineChatFile'],
  key: string
): InlineChatKeyResolutionState | null {
  const queue = resolutionQueueByResolveFn.get(unwrapAppStoreAction(resolveFn))
  return queue?.getKeyResolutionState(key) ?? null
}

function markMatchingResolutionsStale(
  set: InlineChatSet,
  resolutionQueue: InlineChatResolutionQueue,
  refreshLoaded: boolean,
  shouldInvalidate: (key: string, entry: InlineChatFileResolutionEntry) => boolean
): void {
  const keysToRefresh: string[] = []
  set((state) => {
    let next: Record<string, InlineChatFileResolutionEntry> | null = null
    for (const [key, entry] of Object.entries(state.inlineChatFileResolutions)) {
      if (!shouldInvalidate(key, entry)) {
        continue
      }
      keysToRefresh.push(key)
      if (!entry.stale) {
        next ??= { ...state.inlineChatFileResolutions }
        next[key] = { ...entry, stale: true }
      }
    }
    return next ? { inlineChatFileResolutions: next } : state
  })
  if (refreshLoaded) {
    for (const key of keysToRefresh) {
      resolutionQueue.scheduleDebouncedResolve(key)
    }
  }
}

export function createInlineChatResolutionActions(
  set: InlineChatSet,
  resolutionQueue: InlineChatResolutionQueue
): InlineChatResolutionActions {
  const resolveInlineChatFile: InlineChatSlice['resolveInlineChatFile'] = async (
    params,
    options
  ) => {
    const canonicalHostId = resolveInlineChatStoreHostId(params.hostId)
    if (!canonicalHostId || !resolveInlineChatRpcTarget(canonicalHostId)) {
      return null
    }
    const request: InlineChatFileResolutionRequest = {
      hostId: canonicalHostId,
      worktree: normalizeInlineChatWorktreeSelector(params.worktree),
      filePath: normalizeInlineChatFileKeyPath(params.filePath),
      viewTarget: params.viewTarget,
      ...(params.workingTreeOldPath
        ? { workingTreeOldPath: normalizeInlineChatFileKeyPath(params.workingTreeOldPath) }
        : {}),
      includeNonAncestorUnanchored: params.includeNonAncestorUnanchored === true
    }
    const key = buildInlineChatFileResolutionKey(request)
    const generation = resolutionQueue.nextResolutionGeneration(key)
    set((state) => {
      const existing = state.inlineChatFileResolutions[key]
      const nextEntry: InlineChatFileResolutionEntry = {
        key,
        request,
        status: existing?.result ? 'ready' : 'loading',
        result: existing?.result ?? null,
        error: null,
        stale: Boolean(existing?.result),
        generation,
        updatedAt: Date.now()
      }
      const protectedKeys = new Set<string>([key])
      if (state.inlineChatFloatingWindow?.resolutionKey) {
        protectedKeys.add(state.inlineChatFloatingWindow.resolutionKey)
      }
      return {
        inlineChatFileResolutions: trimInlineChatResolutionCache(
          { ...state.inlineChatFileResolutions, [key]: nextEntry },
          protectedKeys,
          (evictedKey) => resolutionQueue.dropResolutionKey(evictedKey)
        )
      }
    })

    try {
      const result = await resolveInlineChatsForFile(
        {
          worktree: request.worktree,
          filePath: request.filePath,
          viewTarget: request.viewTarget,
          ...(request.workingTreeOldPath ? { workingTreeOldPath: request.workingTreeOldPath } : {}),
          ...(request.includeNonAncestorUnanchored ? { includeNonAncestorUnanchored: true } : {})
        },
        canonicalHostId,
        options
      )
      if (!resolutionQueue.isLatestResolutionGeneration(key, generation)) {
        return null
      }
      resolutionQueue.finishResolutionGeneration(key, generation)
      const patches = resolutionQueue.consumeInFlightLiveStates(key, generation)
      const reconciledResult = applyThreadLiveStatePatchesToResult(result, canonicalHostId, patches)
      let invalidatedWhileInFlight = false
      set((state) => {
        const existing = state.inlineChatFileResolutions[key]
        if (!existing) {
          return state
        }
        const candidateEntry: InlineChatFileResolutionEntry = {
          key,
          request,
          status: 'ready',
          result: reconciledResult,
          error: null,
          stale: false,
          generation,
          updatedAt: Date.now()
        }
        const invalidation = resolutionQueue.consumeMatchingLoadingInvalidation(
          candidateEntry,
          canonicalHostId,
          generation
        )
        invalidatedWhileInFlight = invalidation.stale
        if (invalidation.refreshLoaded) {
          resolutionQueue.scheduleDebouncedResolve(key)
        }
        if (invalidation.stale) {
          return {
            inlineChatFileResolutions: {
              ...state.inlineChatFileResolutions,
              [key]: buildInvalidatedResolutionEntry(existing, generation)
            }
          }
        }
        const nextWindow = syncWindowFromResolvedResult(
          state.inlineChatFloatingWindow,
          canonicalHostId,
          key,
          reconciledResult
        )
        return {
          inlineChatFileResolutions: { ...state.inlineChatFileResolutions, [key]: candidateEntry },
          ...(nextWindow !== state.inlineChatFloatingWindow
            ? { inlineChatFloatingWindow: nextWindow }
            : {})
        }
      })
      return invalidatedWhileInFlight ? null : reconciledResult
    } catch (error) {
      if (!resolutionQueue.isLatestResolutionGeneration(key, generation)) {
        return null
      }
      resolutionQueue.finishResolutionGeneration(key, generation)
      resolutionQueue.clearInvalidationForGeneration(key, generation)
      set((state) => {
        const next = buildResolutionFailurePatch(
          state.inlineChatFileResolutions,
          resolutionQueue,
          key,
          generation,
          error
        )
        return next ? { inlineChatFileResolutions: next } : state
      })
      return null
    }
  }
  resolutionQueueByResolveFn.set(resolveInlineChatFile, resolutionQueue)

  return {
    resolveInlineChatFile,

    invalidateInlineChatRepo: (hostId, repoCommonDirKey, options) => {
      const canonicalHostId = resolveInlineChatStoreHostId(hostId)
      if (!canonicalHostId) {
        return
      }
      const filePathSet =
        options?.filePaths && options.filePaths.length > 0
          ? new Set(options.filePaths.map(normalizeInlineChatFileKeyPath))
          : null
      const refreshLoaded = options?.refreshLoaded !== false
      markMatchingResolutionsStale(set, resolutionQueue, refreshLoaded, (key, entry) => {
        if (
          filePathSet &&
          !filePathSet.has(entry.request.filePath) &&
          (!entry.request.workingTreeOldPath || !filePathSet.has(entry.request.workingTreeOldPath))
        ) {
          return false
        }
        const inFlight = resolutionQueue.isResolutionInFlight(key, entry.generation)
        if (entry.request.hostId === canonicalHostId && entry.result === null && inFlight) {
          resolutionQueue.recordLoadingInvalidation(key, entry.generation, {
            repoCommonDirKey,
            remoteKeys: options?.remoteKeys,
            refreshLoaded
          })
          return false
        }
        const matches = resolutionMatchesRepoScope(
          entry,
          canonicalHostId,
          repoCommonDirKey,
          options?.remoteKeys
        )
        if (matches && inFlight) {
          resolutionQueue.recordDirectInFlightInvalidation(key, entry.generation, refreshLoaded)
        }
        return matches
      })
    },

    invalidateInlineChatWorktree: (worktree, hostId, options) => {
      const canonicalHostId = resolveInlineChatStoreHostId(hostId)
      if (!canonicalHostId) {
        return
      }
      const normalizedWorktree = normalizeInlineChatWorktreeSelector(worktree)
      const refreshLoaded = options?.refreshLoaded !== false
      markMatchingResolutionsStale(set, resolutionQueue, refreshLoaded, (key, entry) => {
        const matches =
          entry.request.hostId === canonicalHostId && entry.request.worktree === normalizedWorktree
        if (matches && resolutionQueue.isResolutionInFlight(key, entry.generation)) {
          resolutionQueue.recordDirectInFlightInvalidation(key, entry.generation, refreshLoaded)
        }
        return matches
      })
    },

    evictInlineChatFileResolution: (key) => {
      resolutionQueue.dropResolutionKey(key)
      set((state) => {
        if (!Object.hasOwn(state.inlineChatFileResolutions, key)) {
          return state
        }
        const next = { ...state.inlineChatFileResolutions }
        delete next[key]
        return { inlineChatFileResolutions: next }
      })
    },

    evictInlineChatWorktreeResolutions: (worktree, hostId) => {
      const canonicalHostId = resolveInlineChatStoreHostId(hostId)
      if (!canonicalHostId) {
        return
      }
      const normalizedWorktree = normalizeInlineChatWorktreeSelector(worktree)
      set((state) => {
        let next: Record<string, InlineChatFileResolutionEntry> | null = null
        for (const [key, entry] of Object.entries(state.inlineChatFileResolutions)) {
          if (
            entry.request.hostId === canonicalHostId &&
            entry.request.worktree === normalizedWorktree
          ) {
            resolutionQueue.dropResolutionKey(key)
            next ??= { ...state.inlineChatFileResolutions }
            delete next[key]
          }
        }
        return next ? { inlineChatFileResolutions: next } : state
      })
    }
  }
}
