import type { StateCreator } from 'zustand'
import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type { ResolvedInlineChatThread } from '../../../../../shared/inline-chat/inline-chat-types'
import {
  branchInlineChatInWorkspace as rpcBranchInlineChatInWorkspace,
  createInlineChat as rpcCreateInlineChat,
  forkInlineChat as rpcForkInlineChat,
  reanchorInlineChat as rpcReanchorInlineChat
} from '@/runtime/inline-chat/inline-chat-rpc-client'
import { normalizeInlineChatWorktreeSelector } from '@/runtime/inline-chat/inline-chat-rpc-target'
import type { AppState } from '../../types'
import { createInlineChatDeleteRenameActions } from './inline-chat-delete-rename-actions'
import {
  insertThreadIntoResolutions,
  upsertAnchorInResolutions
} from './inline-chat-resolution-patches'
import {
  commitInlineChatSlicePatch,
  inlineChatSignalCallOptions,
  resolveInlineChatMutationHost
} from './inline-chat-slice-commit'
import { normalizeInlineChatFileKeyPath } from './inline-chat-store-keys'
import type { InlineChatFloatingWindowState, InlineChatSlice } from './inline-chat-store-types'
import {
  insertThreadIntoWindow,
  pruneHiddenByFile,
  syncWindowAfterAnchorMerge
} from './inline-chat-window-sync'

type InlineChatSet = Parameters<StateCreator<AppState, [], [], InlineChatSlice>>[0]
type InlineChatGet = Parameters<StateCreator<AppState, [], [], InlineChatSlice>>[1]

type InlineChatMutationActions = Pick<
  InlineChatSlice,
  | 'createInlineChat'
  | 'forkInlineChat'
  | 'branchInlineChatInWorkspace'
  | 'reanchorInlineChat'
  | 'renameInlineChatThread'
  | 'deleteInlineChatThread'
  | 'deleteInlineChatAnchor'
>

function syncForkedThread(
  set: InlineChatSet,
  hostId: ExecutionHostId,
  thread: ResolvedInlineChatThread,
  sourceThreadId: string
): void {
  set((state) =>
    commitInlineChatSlicePatch(
      state,
      insertThreadIntoResolutions(state.inlineChatFileResolutions, hostId, thread),
      insertThreadIntoWindow(state.inlineChatFloatingWindow, hostId, thread, sourceThreadId)
    )
  )
}

function triggerImmediateResolutionRefresh(
  get: InlineChatGet,
  resolutionKey: string | null | undefined
): void {
  if (!resolutionKey) {
    return
  }
  const entry = get().inlineChatFileResolutions[resolutionKey]
  if (entry) {
    void get().resolveInlineChatFile(entry.request, { background: true })
  }
}

export function createInlineChatMutationActions(
  set: InlineChatSet,
  get: InlineChatGet
): InlineChatMutationActions {
  return {
    createInlineChat: async (params, options) => {
      const hostId = resolveInlineChatMutationHost(get(), options?.hostId)
      const normalizedWorktree = normalizeInlineChatWorktreeSelector(params.worktree)
      const hasDirtyBuffer = 'dirtyBuffer' in params && params.dirtyBuffer !== undefined
      const result = await rpcCreateInlineChat(params, hostId, inlineChatSignalCallOptions(options))
      set((state) => {
        const nextResolutions = upsertAnchorInResolutions(
          state.inlineChatFileResolutions,
          hostId,
          result.anchor,
          {
            resolutionKey: options?.resolutionKey,
            skipTargetUpsert: hasDirtyBuffer
          }
        )
        const current = state.inlineChatFloatingWindow
        let nextWindow: InlineChatFloatingWindowState | null = current
        let nextHidden = state.inlineChatHiddenByFileId
        if (options?.openInFloatingWindow) {
          const fileId = options.openInFloatingWindow.fileId ?? null
          nextWindow = {
            mode: 'thread',
            hostId,
            worktree: normalizedWorktree,
            worktreeId: options.openInFloatingWindow.worktreeId,
            fileId,
            filePath: normalizeInlineChatFileKeyPath(options.openInFloatingWindow.filePath),
            viewTarget: options.openInFloatingWindow.viewTarget,
            resolutionKey: options.resolutionKey ?? null,
            surfaceKind: options.openInFloatingWindow.surfaceKind,
            anchorId: result.anchor.anchorId,
            threadId: result.thread.threadId,
            sessionId: result.thread.sessionId,
            anchorSnapshot: result.anchor,
            anchorRect: options.openInFloatingWindow.anchorRect ?? null,
            hidden: false
          }
          if (fileId && Object.hasOwn(state.inlineChatHiddenByFileId, fileId)) {
            nextHidden = { ...state.inlineChatHiddenByFileId }
            delete nextHidden[fileId]
          }
        } else if (
          current?.mode === 'draft' &&
          current.hostId === hostId &&
          current.worktree === normalizedWorktree &&
          (current.existingAnchorId === result.anchor.anchorId ||
            ('filePath' in params &&
              normalizeInlineChatFileKeyPath(params.filePath) === current.filePath))
        ) {
          nextWindow = {
            mode: 'thread',
            hostId: current.hostId,
            worktree: current.worktree,
            worktreeId: current.worktreeId,
            fileId: current.fileId,
            filePath: current.filePath,
            viewTarget: current.viewTarget,
            resolutionKey: options?.resolutionKey ?? current.resolutionKey,
            surfaceKind: current.surfaceKind,
            anchorId: result.anchor.anchorId,
            threadId: result.thread.threadId,
            sessionId: result.thread.sessionId,
            anchorSnapshot: result.anchor,
            anchorRect: current.anchorRect,
            hidden: false
          }
        } else if (
          current?.mode === 'thread' &&
          current.hostId === hostId &&
          current.anchorId === result.anchor.anchorId
        ) {
          nextWindow = {
            ...current,
            threadId: result.thread.threadId,
            sessionId: result.thread.sessionId,
            anchorSnapshot: result.anchor,
            hidden: false
          }
        }
        return commitInlineChatSlicePatch(state, nextResolutions, nextWindow, nextHidden)
      })
      get().invalidateInlineChatWorktree(normalizedWorktree, hostId, { refreshLoaded: true })
      if (hasDirtyBuffer) {
        triggerImmediateResolutionRefresh(get, options?.resolutionKey)
      }
      return result
    },

    forkInlineChat: async (params, options) => {
      const hostId = resolveInlineChatMutationHost(get(), options?.hostId)
      const result = await rpcForkInlineChat(params, hostId, inlineChatSignalCallOptions(options))
      syncForkedThread(set, hostId, result.thread, params.sourceThreadId)
      return result
    },

    branchInlineChatInWorkspace: async (params, options) => {
      const hostId = resolveInlineChatMutationHost(get(), options?.hostId)
      const result = await rpcBranchInlineChatInWorkspace(
        params,
        hostId,
        inlineChatSignalCallOptions(options)
      )
      syncForkedThread(set, hostId, result.thread, params.sourceThreadId)
      return result
    },

    reanchorInlineChat: async (params, options) => {
      const hostId = resolveInlineChatMutationHost(get(), options?.hostId)
      const normalizedWorktree = normalizeInlineChatWorktreeSelector(params.worktree)
      const hasDirtyBuffer = params.dirtyBuffer !== undefined
      const result = await rpcReanchorInlineChat(
        params,
        hostId,
        inlineChatSignalCallOptions(options)
      )
      const removeIds = result.mergedFromAnchorId
        ? [params.anchorId, result.mergedFromAnchorId]
        : [params.anchorId]
      const removeSet = new Set(removeIds)
      const mergedFromId = result.mergedFromAnchorId ?? params.anchorId
      const normalizedFilePath = normalizeInlineChatFileKeyPath(params.filePath)
      set((state) => {
        const nextHidden = pruneHiddenByFile(state.inlineChatHiddenByFileId, (entry) => {
          if (entry.hostId !== hostId) {
            return entry
          }
          if (entry.mode === 'thread' && removeSet.has(entry.anchorId)) {
            return {
              ...entry,
              anchorId: result.anchor.anchorId,
              filePath: normalizedFilePath,
              viewTarget: params.viewTarget,
              resolutionKey:
                options?.resolutionKey !== undefined ? options.resolutionKey : entry.resolutionKey,
              anchorSnapshot: result.anchor
            }
          }
          if (
            entry.mode === 'draft' &&
            entry.existingAnchorId !== null &&
            removeSet.has(entry.existingAnchorId)
          ) {
            return { ...entry, existingAnchorId: result.anchor.anchorId }
          }
          return entry
        })
        return commitInlineChatSlicePatch(
          state,
          upsertAnchorInResolutions(state.inlineChatFileResolutions, hostId, result.anchor, {
            resolutionKey: options?.resolutionKey,
            removeAnchorIds: removeIds,
            skipTargetUpsert: hasDirtyBuffer
          }),
          syncWindowAfterAnchorMerge(
            state.inlineChatFloatingWindow,
            hostId,
            mergedFromId,
            result.anchor.anchorId,
            result.anchor,
            {
              filePath: normalizedFilePath,
              viewTarget: params.viewTarget,
              ...(options?.resolutionKey !== undefined
                ? { resolutionKey: options.resolutionKey }
                : {})
            }
          ),
          nextHidden
        )
      })
      get().invalidateInlineChatWorktree(normalizedWorktree, hostId, { refreshLoaded: true })
      if (hasDirtyBuffer) {
        triggerImmediateResolutionRefresh(get, options?.resolutionKey)
      }
      return result
    },

    ...createInlineChatDeleteRenameActions(set, get)
  }
}
