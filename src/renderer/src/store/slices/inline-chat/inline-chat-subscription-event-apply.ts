import type { StateCreator } from 'zustand'
import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type { InlineChatSubscriptionEvent } from '../../../../../shared/inline-chat/inline-chat-types'
import type { AppState } from '../../types'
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
  pruneHiddenByFile,
  retargetSnapshotAnchorId,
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
    set((state) => {
      const nextHidden = pruneHiddenByFile(state.inlineChatHiddenByFileId, (entry) => {
        if (entry.hostId !== hostId) {
          return entry
        }
        if (entry.mode === 'thread' && entry.anchorId === event.anchorId) {
          return null
        }
        if (entry.mode === 'draft' && entry.existingAnchorId === event.anchorId) {
          return { ...entry, existingAnchorId: null }
        }
        return entry
      })
      return commitInlineChatSlicePatch(
        state,
        removeAnchorFromResolutions(state.inlineChatFileResolutions, hostId, event.anchorId),
        syncWindowAfterAnchorDeletion(state.inlineChatFloatingWindow, hostId, event.anchorId),
        nextHidden
      )
    })
    get().invalidateInlineChatRepo(hostId, event.repoCommonDirKey, {
      remoteKeys: event.remoteKeys,
      refreshLoaded: true
    })
    return
  }

  if (event.type === 'threadDeleted') {
    set((state) => {
      const nextHidden = pruneHiddenByFile(state.inlineChatHiddenByFileId, (entry) => {
        if (entry.hostId !== hostId) {
          return entry
        }
        if (entry.mode === 'draft') {
          return event.anchorDeleted && entry.existingAnchorId === event.anchorId
            ? { ...entry, existingAnchorId: null }
            : entry
        }
        if (entry.anchorId !== event.anchorId) {
          return entry
        }
        return event.anchorDeleted || entry.threadId === event.threadId ? null : entry
      })
      return commitInlineChatSlicePatch(
        state,
        removeThreadFromResolutions(
          state.inlineChatFileResolutions,
          hostId,
          event.anchorId,
          event.threadId,
          event.anchorDeleted
        ),
        syncWindowAfterThreadDeletion(
          state.inlineChatFloatingWindow,
          hostId,
          event.anchorId,
          event.threadId,
          event.anchorDeleted
        ),
        nextHidden
      )
    })
    get().invalidateInlineChatRepo(hostId, event.repoCommonDirKey, {
      remoteKeys: event.remoteKeys,
      refreshLoaded: true
    })
    return
  }

  if (
    (event.type === 'anchorUpdated' || event.type === 'anchorPromoted') &&
    event.mergedFromAnchorId
  ) {
    const mergedFromId = event.mergedFromAnchorId
    set((state) => {
      const nextHidden = pruneHiddenByFile(state.inlineChatHiddenByFileId, (entry) => {
        if (entry.hostId !== hostId) {
          return entry
        }
        if (entry.mode === 'thread' && entry.anchorId === mergedFromId) {
          return {
            ...entry,
            anchorId: event.anchorId,
            anchorSnapshot: retargetSnapshotAnchorId(entry.anchorSnapshot, event.anchorId)
          }
        }
        if (entry.mode === 'draft' && entry.existingAnchorId === mergedFromId) {
          return { ...entry, existingAnchorId: event.anchorId }
        }
        return entry
      })
      return commitInlineChatSlicePatch(
        state,
        removeAnchorFromResolutions(state.inlineChatFileResolutions, hostId, mergedFromId),
        syncWindowAfterAnchorMerge(
          state.inlineChatFloatingWindow,
          hostId,
          mergedFromId,
          event.anchorId
        ),
        nextHidden
      )
    })
  }

  get().invalidateInlineChatRepo(hostId, event.repoCommonDirKey, {
    remoteKeys: event.remoteKeys,
    refreshLoaded: true
  })
}
