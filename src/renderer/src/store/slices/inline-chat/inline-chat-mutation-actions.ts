import type { StateCreator } from 'zustand'
import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type {
  InlineChatReanchorResult,
  ResolvedInlineChatThread
} from '../../../../../shared/inline-chat/inline-chat-types'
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
import { resolveInlineChatCreation, settleCreatedInlineChat } from './inline-chat-created-window'
import { moveInlineChatComposer } from './inline-chat-composer-lifetime'
import { InlineChatReanchors } from './inline-chat-reanchor-lifetime'
import { transitionInlineChatWindows } from './inline-chat-window-transitions'
import {
  buildInlineChatFileResolutionKey,
  normalizeInlineChatFileKeyPath
} from './inline-chat-store-keys'
import type { InlineChatSlice } from './inline-chat-store-types'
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
  | 'observeInlineChatAnchorChange'
  | 'renameInlineChatThread'
  | 'deleteInlineChatThread'
  | 'deleteInlineChatAnchor'
>

function syncForkedThread(
  set: InlineChatSet,
  hostId: ExecutionHostId,
  thread: ResolvedInlineChatThread,
  sourceThreadId: string | undefined,
  worktree: string
): void {
  set((state) =>
    commitInlineChatSlicePatch(
      state,
      insertThreadIntoResolutions(state.inlineChatFileResolutions, hostId, thread, worktree),
      state.inlineChatFloatingWindow?.worktree === worktree
        ? insertThreadIntoWindow(state.inlineChatFloatingWindow, hostId, thread, sourceThreadId)
        : state.inlineChatFloatingWindow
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
  const reanchors = new InlineChatReanchors()
  return {
    observeInlineChatAnchorChange: reanchors.observe,
    createInlineChat: async (params, options) => {
      const hostId = resolveInlineChatMutationHost(options.hostId)
      const normalizedWorktree = normalizeInlineChatWorktreeSelector(params.worktree)
      const hasDirtyBuffer = 'dirtyBuffer' in params && params.dirtyBuffer !== undefined
      const reply = await rpcCreateInlineChat(params, hostId, inlineChatSignalCallOptions(options))
      let result = reply
      if (options.draftId !== undefined && !options.openInFloatingWindow) {
        const readOwner = () =>
          resolveInlineChatCreation(get(), reply, hostId, normalizedWorktree, params, options)
        let owner = readOwner()
        if (owner?.result === null && owner.request) {
          await get().resolveInlineChatFile(owner.request, { background: true })
          owner = readOwner()
        }
        if (!owner?.result) {
          if (owner) {
            set((state) =>
              transitionInlineChatWindows(state, state.inlineChatFileResolutions, (win) =>
                settleCreatedInlineChat(win, null, hostId, normalizedWorktree, params, options)
              )
            )
          }
          get().invalidateInlineChatWorktree(normalizedWorktree, hostId, { refreshLoaded: true })
          return reply
        }
        result = owner.result
      }
      set((state) => {
        const nextResolutions =
          result !== reply
            ? state.inlineChatFileResolutions
            : upsertAnchorInResolutions(state.inlineChatFileResolutions, hostId, result.anchor, {
                resolutionKey: options.resolutionKey,
                worktree: normalizedWorktree,
                skipTargetUpsert: hasDirtyBuffer
              })
        if (!options.openInFloatingWindow) {
          return transitionInlineChatWindows(state, nextResolutions, (win, visible) => {
            if (
              visible &&
              options.draftId === undefined &&
              win.mode === 'thread' &&
              win.worktree === normalizedWorktree &&
              win.hostId === hostId &&
              win.anchorId === result.anchor.anchorId &&
              !win.historyOnly
            ) {
              return moveInlineChatComposer(win, {
                ...win,
                threadId: result.thread.threadId,
                sessionId: result.thread.sessionId,
                anchorSnapshot: result.anchor
              })
            }
            return settleCreatedInlineChat(win, result, hostId, normalizedWorktree, params, options)
          })
        }
        const openedFileId = options.openInFloatingWindow.fileId ?? null
        const nextWindow = moveInlineChatComposer(state.inlineChatFloatingWindow, {
          mode: 'thread',
          hostId,
          worktree: normalizedWorktree,
          worktreeId: options.openInFloatingWindow.worktreeId,
          fileId: openedFileId,
          filePath: normalizeInlineChatFileKeyPath(options.openInFloatingWindow.filePath),
          viewTarget: options.openInFloatingWindow.viewTarget,
          resolutionKey: options.resolutionKey ?? null,
          surfaceKind: options.openInFloatingWindow.surfaceKind,
          anchorId: result.anchor.anchorId,
          threadId: result.thread.threadId,
          sessionId: result.thread.sessionId,
          anchorSnapshot: result.anchor,
          anchorRect: options.openInFloatingWindow.anchorRect ?? null
        })
        const nextHidden = pruneHiddenByFile(state.inlineChatHiddenByFileId, (entry, fileId) => {
          if (openedFileId !== null && fileId === openedFileId) {
            return null
          }
          return entry
        })
        return commitInlineChatSlicePatch(state, nextResolutions, nextWindow, nextHidden)
      })
      get().invalidateInlineChatWorktree(normalizedWorktree, hostId, { refreshLoaded: true })
      if (hasDirtyBuffer) {
        triggerImmediateResolutionRefresh(get, options.resolutionKey)
      }
      return result
    },

    forkInlineChat: async (params, options) => {
      const hostId = resolveInlineChatMutationHost(options.hostId)
      const result = await rpcForkInlineChat(params, hostId, inlineChatSignalCallOptions(options))
      syncForkedThread(
        set,
        hostId,
        result.thread,
        options.selectForkIf?.() === false ? undefined : params.sourceThreadId,
        normalizeInlineChatWorktreeSelector(params.worktree)
      )
      return result
    },

    branchInlineChatInWorkspace: async (params, options) => {
      const hostId = resolveInlineChatMutationHost(options.hostId)
      const result = await rpcBranchInlineChatInWorkspace(
        params,
        hostId,
        inlineChatSignalCallOptions(options)
      )
      syncForkedThread(
        set,
        hostId,
        result.thread,
        options.selectForkIf?.() === false ? undefined : params.sourceThreadId,
        normalizeInlineChatWorktreeSelector(params.worktree)
      )
      return result
    },

    reanchorInlineChat: async (params, options) => {
      const hostId = resolveInlineChatMutationHost(options.hostId)
      const normalizedWorktree = normalizeInlineChatWorktreeSelector(params.worktree)
      const hasDirtyBuffer = params.dirtyBuffer !== undefined
      const pending = reanchors.begin(
        get(),
        hostId,
        params.anchorId,
        options.resolutionKey ?? buildInlineChatFileResolutionKey({ ...params, hostId }),
        options.signal
      )
      let result: InlineChatReanchorResult
      try {
        result = await rpcReanchorInlineChat(params, hostId, inlineChatSignalCallOptions(options))
        if (!pending.accept(get(), result)) {
          get().invalidateInlineChatWorktree(normalizedWorktree, hostId, { refreshLoaded: true })
          return result
        }
      } finally {
        pending.release()
      }
      const removeIds = result.mergedFromAnchorId
        ? [params.anchorId, result.mergedFromAnchorId]
        : [params.anchorId]
      const mergedFromId = result.mergedFromAnchorId ?? params.anchorId
      const normalizedFilePath = normalizeInlineChatFileKeyPath(params.filePath)
      set((state) => {
        return transitionInlineChatWindows(
          state,
          upsertAnchorInResolutions(state.inlineChatFileResolutions, hostId, result.anchor, {
            resolutionKey: options.resolutionKey,
            worktree: normalizedWorktree,
            removeAnchorIds: removeIds,
            skipTargetUpsert: hasDirtyBuffer
          }),
          (win) =>
            syncWindowAfterAnchorMerge(
              win,
              hostId,
              mergedFromId,
              result.anchor.anchorId,
              win.worktree === normalizedWorktree ? result.anchor : undefined,
              win.worktree === normalizedWorktree
                ? {
                    filePath: normalizedFilePath,
                    viewTarget: params.viewTarget,
                    surfaceKind: options.surfaceKind,
                    selection: params,
                    resolutionKey: options.resolutionKey
                  }
                : undefined
            )
        )
      })
      get().invalidateInlineChatWorktree(normalizedWorktree, hostId, { refreshLoaded: true })
      if (hasDirtyBuffer) {
        triggerImmediateResolutionRefresh(get, options.resolutionKey)
      }
      return result
    },

    ...createInlineChatDeleteRenameActions(set, get)
  }
}
