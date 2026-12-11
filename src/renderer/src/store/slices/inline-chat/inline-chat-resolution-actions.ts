import type { StateCreator } from 'zustand'
import { resolveInlineChatsForFile } from '@/runtime/inline-chat/inline-chat-rpc-client'
import {
  normalizeInlineChatWorktreeSelector,
  resolveInlineChatRpcTarget
} from '@/runtime/inline-chat/inline-chat-rpc-target'
import type { AppState } from '../../types'
import type { InlineChatResolutionQueue } from './inline-chat-resolution-queue'
import { resolutionMatchesRepoScope } from './inline-chat-resolution-patches'
import {
  resolveInlineChatStoreHostId,
  trimInlineChatResolutionCache
} from './inline-chat-slice-commit'
import {
  buildInlineChatFileResolutionKey,
  normalizeInlineChatFileKeyPath
} from './inline-chat-store-keys'
import type {
  InlineChatFileResolutionEntry,
  InlineChatFileResolutionRequest,
  InlineChatSlice
} from './inline-chat-store-types'
import { syncWindowFromResolvedResult } from './inline-chat-window-sync'

type InlineChatSet = Parameters<StateCreator<AppState, [], [], InlineChatSlice>>[0]

type InlineChatResolutionActions = Pick<
  InlineChatSlice,
  | 'resolveInlineChatFile'
  | 'invalidateInlineChatRepo'
  | 'invalidateInlineChatWorktree'
  | 'evictInlineChatFileResolution'
  | 'evictInlineChatWorktreeResolutions'
>

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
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
  return {
    resolveInlineChatFile: async (params, options) => {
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
      const now = Date.now()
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
          updatedAt: now
        }
        const protectedKeys = new Set<string>([key])
        if (state.inlineChatFloatingWindow?.resolutionKey) {
          protectedKeys.add(state.inlineChatFloatingWindow.resolutionKey)
        }
        const trimmed = trimInlineChatResolutionCache(
          { ...state.inlineChatFileResolutions, [key]: nextEntry },
          protectedKeys,
          (evictedKey) => resolutionQueue.dropResolutionKey(evictedKey)
        )
        return { inlineChatFileResolutions: trimmed }
      })

      try {
        const result = await resolveInlineChatsForFile(
          {
            worktree: request.worktree,
            filePath: request.filePath,
            viewTarget: request.viewTarget,
            ...(request.workingTreeOldPath
              ? { workingTreeOldPath: request.workingTreeOldPath }
              : {}),
            ...(request.includeNonAncestorUnanchored ? { includeNonAncestorUnanchored: true } : {})
          },
          canonicalHostId,
          options
        )
        if (!resolutionQueue.isLatestResolutionGeneration(key, generation)) {
          return null
        }
        let shouldRefreshAfterLoad = false
        set((state) => {
          if (!Object.hasOwn(state.inlineChatFileResolutions, key)) {
            return state
          }
          const candidateEntry: InlineChatFileResolutionEntry = {
            key,
            request,
            status: 'ready',
            result,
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
          shouldRefreshAfterLoad = invalidation.refreshLoaded
          const nextEntry = invalidation.stale ? { ...candidateEntry, stale: true } : candidateEntry
          const nextWindow = syncWindowFromResolvedResult(
            state.inlineChatFloatingWindow,
            canonicalHostId,
            key,
            result
          )
          return {
            inlineChatFileResolutions: { ...state.inlineChatFileResolutions, [key]: nextEntry },
            ...(nextWindow !== state.inlineChatFloatingWindow
              ? { inlineChatFloatingWindow: nextWindow }
              : {})
          }
        })
        if (shouldRefreshAfterLoad) {
          resolutionQueue.scheduleDebouncedResolve(key)
        }
        return result
      } catch (error) {
        if (!resolutionQueue.isLatestResolutionGeneration(key, generation)) {
          return null
        }
        if (isAbortError(error)) {
          set((state) => {
            const existing = state.inlineChatFileResolutions[key]
            if (!existing || existing.generation !== generation) {
              return state
            }
            if (existing.result === null && existing.status === 'loading') {
              resolutionQueue.dropResolutionKey(key)
              const next = { ...state.inlineChatFileResolutions }
              delete next[key]
              return { inlineChatFileResolutions: next }
            }
            return state
          })
          return null
        }
        set((state) => {
          const existing = state.inlineChatFileResolutions[key]
          if (!existing) {
            return state
          }
          return {
            inlineChatFileResolutions: {
              ...state.inlineChatFileResolutions,
              [key]: {
                ...existing,
                status: 'error',
                error: errorMessage(error),
                stale: true,
                generation,
                updatedAt: Date.now()
              }
            }
          }
        })
        return null
      }
    },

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
        if (
          entry.request.hostId === canonicalHostId &&
          entry.status === 'loading' &&
          entry.result === null
        ) {
          resolutionQueue.recordLoadingInvalidation(key, entry.generation, {
            repoCommonDirKey,
            remoteKeys: options?.remoteKeys,
            refreshLoaded
          })
          return false
        }
        return resolutionMatchesRepoScope(
          entry,
          canonicalHostId,
          repoCommonDirKey,
          options?.remoteKeys
        )
      })
    },

    invalidateInlineChatWorktree: (worktree, hostId, options) => {
      const canonicalHostId = resolveInlineChatStoreHostId(hostId)
      if (!canonicalHostId) {
        return
      }
      const normalizedWorktree = normalizeInlineChatWorktreeSelector(worktree)
      markMatchingResolutionsStale(
        set,
        resolutionQueue,
        options?.refreshLoaded !== false,
        (_key, entry) =>
          entry.request.hostId === canonicalHostId && entry.request.worktree === normalizedWorktree
      )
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
