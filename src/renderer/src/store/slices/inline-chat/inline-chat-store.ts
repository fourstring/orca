import type { StateCreator } from 'zustand'
import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type { InlineChatCapabilities } from '../../../../../shared/inline-chat/inline-chat-types'
import { getInlineChatCapabilities } from '@/runtime/inline-chat/inline-chat-rpc-client'
import { resolveInlineChatRpcTarget } from '@/runtime/inline-chat/inline-chat-rpc-target'
import type { AppState } from '../../types'
import { createInlineChatFloatingActions } from './inline-chat-floating-actions'
import { readInitialInlineChatFloatingGeometry } from './inline-chat-floating-geometry'
import { createInlineChatMutationActions } from './inline-chat-mutation-actions'
import { InlineChatStoreCoordinator } from './inline-chat-repo-subscriptions'
import { createInlineChatResolutionActions } from './inline-chat-resolution-actions'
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
  const coordinator = new InlineChatStoreCoordinator({
    onEvent: (hostId, event) => applyInlineChatSubscriptionEvent(set, get, hostId, event),
    onResync: (hostId, repoCommonDirKey) => {
      get().invalidateInlineChatRepo(hostId, repoCommonDirKey, { refreshLoaded: true })
    },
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
      const inFlight = coordinator.getInFlightCapabilities(canonicalHostId)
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
      coordinator.setInFlightCapabilities(canonicalHostId, request)
      try {
        return await request
      } finally {
        coordinator.clearInFlightCapabilities(canonicalHostId, request)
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
      return coordinator.ensureRepoSubscribed(canonicalHostId, repoCommonDirKey, allRemoteKeys)
    },

    releaseInlineChatRepoSubscription: (hostId, repoCommonDirKey) => {
      const canonicalHostId = resolveInlineChatStoreHostId(hostId)
      if (!canonicalHostId || !repoCommonDirKey) {
        return
      }
      coordinator.releaseRepoSubscription(canonicalHostId, repoCommonDirKey)
    },

    ...createInlineChatResolutionActions(set, coordinator),
    ...createInlineChatFloatingActions(set),
    ...createInlineChatMutationActions(set, get)
  }
}
