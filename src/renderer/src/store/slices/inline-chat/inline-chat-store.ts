import type { StateCreator } from 'zustand'
import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type { InlineChatCapabilities } from '../../../../../shared/inline-chat/inline-chat-types'
import { getInlineChatCapabilities } from '@/runtime/inline-chat/inline-chat-rpc-client'
import { resolveInlineChatRpcTarget } from '@/runtime/inline-chat/inline-chat-rpc-target'
import type { AppState } from '../../types'
import { createInlineChatFloatingActions } from './inline-chat-floating-actions'
import { readInitialInlineChatFloatingGeometry } from './inline-chat-floating-geometry'
import { createInlineChatMutationActions } from './inline-chat-mutation-actions'
import { InlineChatRepoSubscriptions } from './inline-chat-repo-subscriptions'
import { createInlineChatResolutionActions } from './inline-chat-resolution-actions'
import { InlineChatResolutionQueue } from './inline-chat-resolution-queue'
import { resolutionMatchesRepoScope } from './inline-chat-resolution-patches'
import { resolveInlineChatStoreHostId } from './inline-chat-slice-commit'
import type { InlineChatFileResolutionEntry, InlineChatSlice } from './inline-chat-store-types'
import { applyInlineChatSubscriptionEvent } from './inline-chat-subscription-event-apply'

export type { InlineChatSlice }

function capabilitiesEqual(
  left: InlineChatCapabilities | undefined,
  right: InlineChatCapabilities
): boolean {
  return left !== undefined && left.supported === right.supported && left.reason === right.reason
}

function collectKnownRemoteKeys(
  resolutions: Record<string, InlineChatFileResolutionEntry>,
  hostId: ExecutionHostId,
  repoCommonDirKey: string,
  extraRemoteKeys?: readonly string[]
): string[] {
  const keys = new Set<string>(extraRemoteKeys ?? [])
  for (const entry of Object.values(resolutions)) {
    const identity = entry.result?.repoIdentity
    if (
      entry.request.hostId === hostId &&
      identity?.kind === 'git' &&
      identity.repoCommonDirKey === repoCommonDirKey
    ) {
      for (const remoteKey of identity.remoteKeys) {
        keys.add(remoteKey)
      }
    }
  }
  return Array.from(keys)
}

export const createInlineChatSlice: StateCreator<AppState, [], [], InlineChatSlice> = (
  set,
  get
) => {
  const subscriptions = new InlineChatRepoSubscriptions({
    onEvent: (hostId, event) => applyInlineChatSubscriptionEvent(set, get, hostId, event),
    onResync: (hostId, repoCommonDirKey, reason) => {
      if (reason === 'initial') {
        // Lazily stale pre-existing cached entries without re-resolving inactive tabs or in-flight initial loads.
        set((state) => {
          let next: Record<string, InlineChatFileResolutionEntry> | null = null
          for (const [key, entry] of Object.entries(state.inlineChatFileResolutions)) {
            if (
              entry.result === null ||
              entry.stale ||
              !resolutionMatchesRepoScope(entry, hostId, repoCommonDirKey)
            ) {
              continue
            }
            next ??= { ...state.inlineChatFileResolutions }
            next[key] = { ...entry, stale: true }
          }
          return next ? { inlineChatFileResolutions: next } : state
        })
      } else {
        // True disconnect/filter-expansion recovery marks all repo keys stale lazily; active consumers refresh their own keys.
        get().invalidateInlineChatRepo(hostId, repoCommonDirKey, { refreshLoaded: false })
      }
      const priorityKey = get().inlineChatFloatingWindow?.resolutionKey ?? null
      if (priorityKey && get().inlineChatFileResolutions[priorityKey]?.stale) {
        resolutionQueue.scheduleDebouncedResolve(priorityKey)
      }
    }
  })
  const resolutionQueue = new InlineChatResolutionQueue({
    onTriggerDebouncedResolve: async (key) => {
      const entry = get().inlineChatFileResolutions[key]
      if (!entry) {
        return
      }
      await get().resolveInlineChatFile(entry.request, { background: true })
    },
    getPriorityResolutionKey: () => get().inlineChatFloatingWindow?.resolutionKey ?? null
  })

  return {
    inlineChatCapabilitiesByHost: {},
    inlineChatFileResolutions: {},
    inlineChatFloatingWindow: null,
    inlineChatFloatingGeometry: readInitialInlineChatFloatingGeometry(),
    inlineChatHiddenByFileId: {},

    loadInlineChatCapabilities: async (hostId, options) => {
      const canonicalHostId = resolveInlineChatStoreHostId(hostId)
      if (!canonicalHostId) {
        return { supported: false }
      }
      const cached = get().inlineChatCapabilitiesByHost[canonicalHostId]
      if (cached && !options?.force) {
        return cached
      }
      const inFlight = subscriptions.getInFlightCapabilities(canonicalHostId)
      if (inFlight && !options?.force) {
        return inFlight
      }
      const request = (async (): Promise<InlineChatCapabilities> => {
        try {
          const capabilities = await getInlineChatCapabilities(canonicalHostId, {
            background: true
          })
          set((state) => {
            if (
              capabilitiesEqual(state.inlineChatCapabilitiesByHost[canonicalHostId], capabilities)
            ) {
              return state
            }
            return {
              inlineChatCapabilitiesByHost: {
                ...state.inlineChatCapabilitiesByHost,
                [canonicalHostId]: capabilities
              }
            }
          })
          return capabilities
        } catch {
          return { supported: false }
        }
      })()
      subscriptions.setInFlightCapabilities(canonicalHostId, request)
      try {
        return await request
      } finally {
        subscriptions.clearInFlightCapabilities(canonicalHostId, request)
      }
    },

    ensureInlineChatRepoSubscribed: (hostId, repoCommonDirKey, remoteKeys) => {
      const canonicalHostId = resolveInlineChatStoreHostId(hostId)
      if (!canonicalHostId || !repoCommonDirKey || !resolveInlineChatRpcTarget(canonicalHostId)) {
        return () => undefined
      }
      const allRemoteKeys = collectKnownRemoteKeys(
        get().inlineChatFileResolutions,
        canonicalHostId,
        repoCommonDirKey,
        remoteKeys
      )
      return subscriptions.ensureRepoSubscribed(canonicalHostId, repoCommonDirKey, allRemoteKeys)
    },

    ...createInlineChatResolutionActions(set, resolutionQueue),
    ...createInlineChatFloatingActions(set),
    ...createInlineChatMutationActions(set, get)
  }
}
