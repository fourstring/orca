import type { StateCreator } from 'zustand'
import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import {
  deleteInlineChatAnchor as rpcDeleteInlineChatAnchor,
  deleteInlineChatThread as rpcDeleteInlineChatThread,
  renameInlineChatThread as rpcRenameInlineChatThread
} from '@/runtime/inline-chat/inline-chat-rpc-client'
import type { AppState } from '../../types'
import {
  patchThreadMetadataInResolutions,
  removeAnchorFromResolutions,
  removeThreadFromResolutions
} from './inline-chat-resolution-patches'
import { normalizeInlineChatStoreHostId } from './inline-chat-store-keys'
import type { InlineChatMutationOptions, InlineChatSlice } from './inline-chat-store-types'
import {
  patchThreadMetadataInWindow,
  pruneHiddenByFile,
  syncWindowAfterAnchorDeletion,
  syncWindowAfterThreadDeletion
} from './inline-chat-window-sync'

type InlineChatSet = Parameters<StateCreator<AppState, [], [], InlineChatSlice>>[0]
type InlineChatGet = Parameters<StateCreator<AppState, [], [], InlineChatSlice>>[1]

type InlineChatDeleteRenameActions = Pick<
  InlineChatSlice,
  'renameInlineChatThread' | 'deleteInlineChatThread' | 'deleteInlineChatAnchor'
>

function resolveHost(state: AppState, explicitHostId?: ExecutionHostId | null): ExecutionHostId {
  return normalizeInlineChatStoreHostId(explicitHostId ?? state.inlineChatFloatingWindow?.hostId)
}

function signalCallOptions(options?: InlineChatMutationOptions) {
  return options?.signal ? { signal: options.signal } : undefined
}

function commitSliceDiff(
  state: AppState,
  nextResolutions: AppState['inlineChatFileResolutions'],
  nextWindow: AppState['inlineChatFloatingWindow'],
  nextHidden: AppState['inlineChatHiddenByFileId'] = state.inlineChatHiddenByFileId
): AppState | Partial<AppState> {
  if (
    nextResolutions === state.inlineChatFileResolutions &&
    nextWindow === state.inlineChatFloatingWindow &&
    nextHidden === state.inlineChatHiddenByFileId
  ) {
    return state
  }
  return {
    ...(nextResolutions !== state.inlineChatFileResolutions
      ? { inlineChatFileResolutions: nextResolutions }
      : {}),
    ...(nextWindow !== state.inlineChatFloatingWindow
      ? { inlineChatFloatingWindow: nextWindow }
      : {}),
    ...(nextHidden !== state.inlineChatHiddenByFileId
      ? { inlineChatHiddenByFileId: nextHidden }
      : {})
  }
}

function findAnchorIdForThread(
  state: AppState,
  hostId: ExecutionHostId,
  threadId: string
): string | undefined {
  const active = state.inlineChatFloatingWindow
  if (active?.mode === 'thread' && active.hostId === hostId && active.threadId === threadId) {
    return active.anchorId
  }
  for (const entry of Object.values(state.inlineChatFileResolutions)) {
    if (entry.request.hostId !== hostId || !entry.result) {
      continue
    }
    const hit =
      entry.result.anchored.find((anchor) =>
        anchor.threads.some((thread) => thread.threadId === threadId)
      ) ??
      entry.result.unanchored.find((anchor) =>
        anchor.threads.some((thread) => thread.threadId === threadId)
      )
    if (hit) {
      return hit.anchorId
    }
  }
  return undefined
}

function invalidateWorktreesContainingAnchor(
  get: InlineChatGet,
  hostId: ExecutionHostId,
  anchorId: string
): void {
  const worktrees = new Set<string>()
  for (const entry of Object.values(get().inlineChatFileResolutions)) {
    if (entry.request.hostId !== hostId || !entry.result) {
      continue
    }
    if (
      entry.result.anchored.some((anchor) => anchor.anchorId === anchorId) ||
      entry.result.unanchored.some((anchor) => anchor.anchorId === anchorId)
    ) {
      worktrees.add(entry.request.worktree)
    }
  }
  for (const worktree of worktrees) {
    get().invalidateInlineChatWorktree(worktree, hostId, { refreshLoaded: true })
  }
}

export function createInlineChatDeleteRenameActions(
  set: InlineChatSet,
  get: InlineChatGet
): InlineChatDeleteRenameActions {
  return {
    renameInlineChatThread: async (params, options) => {
      const hostId = resolveHost(get(), options?.hostId)
      const result = await rpcRenameInlineChatThread(params, hostId, signalCallOptions(options))
      const patch = {
        anchorId: result.thread.anchorId,
        threadId: result.thread.threadId,
        title: result.thread.title,
        updatedAt: result.thread.updatedAt
      }
      set((state) =>
        commitSliceDiff(
          state,
          patchThreadMetadataInResolutions(state.inlineChatFileResolutions, hostId, patch),
          patchThreadMetadataInWindow(state.inlineChatFloatingWindow, hostId, patch)
        )
      )
      return result
    },

    deleteInlineChatThread: async (params, options) => {
      const hostId = resolveHost(get(), options?.hostId)
      const result = await rpcDeleteInlineChatThread(params, hostId, signalCallOptions(options))
      if (result.outcome !== 'deleted') {
        return result
      }
      set((state) => {
        const anchorDeleted = result.deletedAnchorId !== undefined
        const targetAnchorId =
          result.deletedAnchorId ?? findAnchorIdForThread(state, hostId, params.threadId)
        if (!targetAnchorId) {
          return state
        }
        const nextHidden = pruneHiddenByFile(state.inlineChatHiddenByFileId, (entry) => {
          if (
            entry.hostId !== hostId ||
            entry.mode !== 'thread' ||
            entry.anchorId !== targetAnchorId
          ) {
            return entry
          }
          return anchorDeleted || entry.threadId === params.threadId ? null : entry
        })
        return commitSliceDiff(
          state,
          removeThreadFromResolutions(
            state.inlineChatFileResolutions,
            hostId,
            targetAnchorId,
            params.threadId,
            anchorDeleted
          ),
          syncWindowAfterThreadDeletion(
            state.inlineChatFloatingWindow,
            hostId,
            targetAnchorId,
            params.threadId,
            anchorDeleted
          ),
          nextHidden
        )
      })
      return result
    },

    deleteInlineChatAnchor: async (params, options) => {
      const hostId = resolveHost(get(), options?.hostId)
      const result = await rpcDeleteInlineChatAnchor(params, hostId, signalCallOptions(options))
      if (result.outcome !== 'deleted') {
        invalidateWorktreesContainingAnchor(get, hostId, params.anchorId)
        return result
      }
      set((state) => {
        const nextHidden = pruneHiddenByFile(state.inlineChatHiddenByFileId, (entry) => {
          if (entry.hostId !== hostId) {
            return entry
          }
          if (entry.mode === 'thread' && entry.anchorId === params.anchorId) {
            return null
          }
          if (entry.mode === 'draft' && entry.existingAnchorId === params.anchorId) {
            return { ...entry, existingAnchorId: null }
          }
          return entry
        })
        return commitSliceDiff(
          state,
          removeAnchorFromResolutions(state.inlineChatFileResolutions, hostId, params.anchorId),
          syncWindowAfterAnchorDeletion(state.inlineChatFloatingWindow, hostId, params.anchorId),
          nextHidden
        )
      })
      return result
    }
  }
}
