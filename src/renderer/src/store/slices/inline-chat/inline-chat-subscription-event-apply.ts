import type { StateCreator } from 'zustand'
import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type { InlineChatSubscriptionEvent } from '../../../../../shared/inline-chat/inline-chat-types'
import type { AppState } from '../../types'
import { transitionInlineChatWindows } from './inline-chat-window-transitions'
import {
  patchThreadLiveStateInResolutions,
  patchThreadMetadataInResolutions,
  removeAnchorFromResolutions,
  removeThreadFromResolutions
} from './inline-chat-resolution-patches'
import { commitInlineChatSlicePatch } from './inline-chat-slice-commit'
import type { InlineChatSlice } from './inline-chat-store-types'
import {
  patchThreadLiveStateInWindow,
  patchThreadMetadataInWindow,
  syncWindowAfterAnchorDeletion,
  syncWindowAfterAnchorMerge,
  syncWindowAfterThreadDeletion
} from './inline-chat-window-sync'

type InlineChatSet = Parameters<StateCreator<AppState, [], [], InlineChatSlice>>[0]
type InlineChatGet = Parameters<StateCreator<AppState, [], [], InlineChatSlice>>[1]

/** Fold any of the 8 `inlineChat.subscribe` event variants into renderer store state cleanly. */
export function applyInlineChatSubscriptionEvent(
  set: InlineChatSet,
  get: InlineChatGet,
  hostId: ExecutionHostId,
  event: InlineChatSubscriptionEvent
): void {
  if (event.type === 'threadLiveStateChanged') {
    set((state) =>
      commitInlineChatSlicePatch(
        state,
        patchThreadLiveStateInResolutions(state.inlineChatFileResolutions, hostId, event),
        patchThreadLiveStateInWindow(state.inlineChatFloatingWindow, hostId, event)
      )
    )
    return
  }

  if (event.type === 'threadUpdated') {
    set((state) =>
      commitInlineChatSlicePatch(
        state,
        patchThreadMetadataInResolutions(state.inlineChatFileResolutions, hostId, event),
        patchThreadMetadataInWindow(state.inlineChatFloatingWindow, hostId, event)
      )
    )
    return
  }

  if (event.type === 'anchorDeleted') {
    get().observeInlineChatAnchorChange(hostId, event.anchorId)
    set((state) => {
      return transitionInlineChatWindows(
        state,
        removeAnchorFromResolutions(state.inlineChatFileResolutions, hostId, event.anchorId),
        (win) => syncWindowAfterAnchorDeletion(win, hostId, event.anchorId)
      )
    })
    get().invalidateInlineChatRepo(hostId, event.repoCommonDirKey, {
      remoteKeys: event.remoteKeys,
      refreshLoaded: true
    })
    return
  }

  if (event.type === 'threadDeleted') {
    get().observeInlineChatAnchorChange(hostId, event.anchorId)
    set((state) => {
      return transitionInlineChatWindows(
        state,
        removeThreadFromResolutions(
          state.inlineChatFileResolutions,
          hostId,
          event.anchorId,
          event.threadId,
          event.anchorDeleted
        ),
        (win) =>
          syncWindowAfterThreadDeletion(
            win,
            hostId,
            event.anchorId,
            event.threadId,
            event.anchorDeleted
          )
      )
    })
    get().invalidateInlineChatRepo(hostId, event.repoCommonDirKey, {
      remoteKeys: event.remoteKeys,
      refreshLoaded: true
    })
    return
  }

  if (event.type === 'anchorUpdated' || event.type === 'anchorPromoted') {
    const mergedFromId = event.mergedFromAnchorId
    if (event.type === 'anchorPromoted' && mergedFromId) {
      get().observeInlineChatAnchorChange(hostId, mergedFromId)
    }
    get().observeInlineChatAnchorChange(
      hostId,
      event.anchorId,
      event.type === 'anchorUpdated'
        ? { from: mergedFromId ?? event.anchorId, path: event.anchorFilePath }
        : undefined
    )
    set((state) => {
      return transitionInlineChatWindows(
        state,
        mergedFromId
          ? removeAnchorFromResolutions(state.inlineChatFileResolutions, hostId, mergedFromId)
          : state.inlineChatFileResolutions,
        (win) =>
          syncWindowAfterAnchorMerge(
            win,
            hostId,
            mergedFromId ?? event.anchorId,
            event.anchorId,
            undefined,
            undefined,
            event.type === 'anchorUpdated' ? event.anchorFilePath : undefined
          )
      )
    })
  }

  get().invalidateInlineChatRepo(hostId, event.repoCommonDirKey, {
    remoteKeys: event.remoteKeys,
    refreshLoaded: true
  })
}
