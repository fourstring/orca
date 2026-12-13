import type { StateCreator } from 'zustand'
import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import {
  deleteInlineChatAnchor as rpcDeleteInlineChatAnchor,
  deleteInlineChatThread as rpcDeleteInlineChatThread,
  renameInlineChatThread as rpcRenameInlineChatThread
} from '@/runtime/inline-chat/inline-chat-rpc-client'
import type { AppState } from '../../types'
import { transitionInlineChatWindows } from './inline-chat-window-transitions'
import {
  patchThreadMetadataInResolutions,
  removeAnchorFromResolutions,
  removeThreadFromResolutions
} from './inline-chat-resolution-patches'
import {
  commitInlineChatSlicePatch,
  inlineChatSignalCallOptions,
  resolveInlineChatMutationHost
} from './inline-chat-slice-commit'
import type { InlineChatSlice } from './inline-chat-store-types'
import {
  patchThreadMetadataInWindow,
  syncWindowAfterAnchorDeletion,
  syncWindowAfterThreadDeletion
} from './inline-chat-window-sync'

type InlineChatSet = Parameters<StateCreator<AppState, [], [], InlineChatSlice>>[0]
type InlineChatGet = Parameters<StateCreator<AppState, [], [], InlineChatSlice>>[1]

type InlineChatDeleteRenameActions = Pick<
  InlineChatSlice,
  'renameInlineChatThread' | 'deleteInlineChatThread' | 'deleteInlineChatAnchor'
>

function findAnchorIdForThread(
  state: AppState,
  hostId: ExecutionHostId,
  threadId: string
): string | undefined {
  const active = state.inlineChatFloatingWindow
  if (
    active?.mode === 'thread' &&
    active.hostId === hostId &&
    (active.threadId === threadId ||
      active.anchorSnapshot?.threads.some((thread) => thread.threadId === threadId))
  ) {
    return active.anchorId
  }
  for (const hidden of Object.values(state.inlineChatHiddenByFileId)) {
    if (
      hidden.mode === 'thread' &&
      hidden.hostId === hostId &&
      (hidden.threadId === threadId ||
        hidden.anchorSnapshot?.threads.some((thread) => thread.threadId === threadId))
    ) {
      return hidden.anchorId
    }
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
  for (const win of [active, ...Object.values(state.inlineChatHiddenByFileId)]) {
    const parked =
      win?.hostId === hostId && win.parkedComposers?.find((item) => item.threadId === threadId)
    if (parked) {
      return parked.anchorId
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
      const hostId = resolveInlineChatMutationHost(options.hostId)
      const result = await rpcRenameInlineChatThread(
        params,
        hostId,
        inlineChatSignalCallOptions(options)
      )
      const patch = {
        anchorId: result.thread.anchorId,
        threadId: result.thread.threadId,
        title: result.thread.title,
        updatedAt: result.thread.updatedAt
      }
      set((state) =>
        commitInlineChatSlicePatch(
          state,
          patchThreadMetadataInResolutions(state.inlineChatFileResolutions, hostId, patch),
          patchThreadMetadataInWindow(state.inlineChatFloatingWindow, hostId, patch)
        )
      )
      return result
    },

    deleteInlineChatThread: async (params, options) => {
      const hostId = resolveInlineChatMutationHost(options.hostId)
      const result = await rpcDeleteInlineChatThread(
        params,
        hostId,
        inlineChatSignalCallOptions(options)
      )
      if (result.outcome !== 'deleted') {
        return result
      }
      const anchorDeleted = result.deletedAnchorId !== undefined
      const targetAnchorId =
        result.deletedAnchorId ?? findAnchorIdForThread(get(), hostId, params.threadId)
      if (!targetAnchorId) {
        return result
      }
      get().observeInlineChatAnchorChange(hostId, targetAnchorId)
      set((state) => {
        return transitionInlineChatWindows(
          state,
          removeThreadFromResolutions(
            state.inlineChatFileResolutions,
            hostId,
            targetAnchorId,
            params.threadId,
            anchorDeleted
          ),
          (win) =>
            syncWindowAfterThreadDeletion(
              win,
              hostId,
              targetAnchorId,
              params.threadId,
              anchorDeleted
            )
        )
      })
      return result
    },

    deleteInlineChatAnchor: async (params, options) => {
      const hostId = resolveInlineChatMutationHost(options.hostId)
      const result = await rpcDeleteInlineChatAnchor(
        params,
        hostId,
        inlineChatSignalCallOptions(options)
      )
      if (result.outcome !== 'deleted') {
        invalidateWorktreesContainingAnchor(get, hostId, params.anchorId)
        return result
      }
      get().observeInlineChatAnchorChange(hostId, params.anchorId)
      set((state) => {
        return transitionInlineChatWindows(
          state,
          removeAnchorFromResolutions(state.inlineChatFileResolutions, hostId, params.anchorId),
          (win) => syncWindowAfterAnchorDeletion(win, hostId, params.anchorId)
        )
      })
      return result
    }
  }
}
