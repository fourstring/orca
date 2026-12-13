import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type {
  InlineChatThreadLiveState,
  ResolvedInlineAnchor,
  ResolvedInlineChatThread,
  ResolveInlineChatsForFileResult
} from '../../../../../shared/inline-chat/inline-chat-types'
import { patchAnchorThread } from './inline-chat-resolution-patches'
import {
  detachInlineChatDraft,
  retargetInlineChatDraft,
  retargetInlineChatThread,
  type InlineChatWindowReanchorTarget
} from './inline-chat-thread-owner'
import {
  forgetInlineChatComposers,
  moveInlineChatComposer,
  survivingInlineChatWindow
} from './inline-chat-composer-lifetime'
import { areResolvedInlineAnchorsEqual } from './inline-chat-state-equality'
import type {
  InlineChatFloatingWindowState,
  InlineChatRememberedFileWindow
} from './inline-chat-store-types'

export {
  retargetSnapshotAnchorId,
  type InlineChatWindowReanchorTarget
} from './inline-chat-thread-owner'

type HiddenByFileMap = Record<string, InlineChatRememberedFileWindow>

export function patchThreadLiveStateInWindow(
  win: InlineChatFloatingWindowState | null,
  hostId: ExecutionHostId,
  patch: { anchorId: string; threadId: string; liveState: InlineChatThreadLiveState }
): InlineChatFloatingWindowState | null {
  if (!win || win.mode !== 'thread' || win.hostId !== hostId || !win.anchorSnapshot) {
    return win
  }
  const updated = patchAnchorThread(win.anchorSnapshot, patch.anchorId, patch.threadId, (thread) =>
    thread.liveState === patch.liveState ? null : { ...thread, liveState: patch.liveState }
  )
  return updated === win.anchorSnapshot ? win : { ...win, anchorSnapshot: updated }
}

export function patchThreadMetadataInWindow(
  win: InlineChatFloatingWindowState | null,
  hostId: ExecutionHostId,
  patch: {
    anchorId: string
    threadId: string
    title?: string
    messageCount?: number
    updatedAt: number
  }
): InlineChatFloatingWindowState | null {
  if (!win || win.mode !== 'thread' || win.hostId !== hostId || !win.anchorSnapshot) {
    return win
  }
  const updated = patchAnchorThread(
    win.anchorSnapshot,
    patch.anchorId,
    patch.threadId,
    (thread) => {
      const nextTitle = patch.title ?? thread.title
      const nextCount = patch.messageCount ?? thread.messageCount
      if (
        nextTitle === thread.title &&
        nextCount === thread.messageCount &&
        patch.updatedAt === thread.updatedAt
      ) {
        return null
      }
      return { ...thread, title: nextTitle, messageCount: nextCount, updatedAt: patch.updatedAt }
    }
  )
  return updated === win.anchorSnapshot ? win : { ...win, anchorSnapshot: updated }
}

export function insertThreadIntoWindow(
  win: InlineChatFloatingWindowState | null,
  hostId: ExecutionHostId,
  thread: ResolvedInlineChatThread,
  switchIfSourceThreadId?: string
): InlineChatFloatingWindowState | null {
  if (!win || win.mode !== 'thread' || win.hostId !== hostId || win.anchorId !== thread.anchorId) {
    return win
  }
  let nextSnapshot = win.anchorSnapshot
  if (nextSnapshot) {
    const existingIndex = nextSnapshot.threads.findIndex(
      (item) => item.threadId === thread.threadId
    )
    const nextThreads =
      existingIndex !== -1
        ? nextSnapshot.threads.map((item, index) => (index === existingIndex ? thread : item))
        : [...nextSnapshot.threads, thread]
    nextSnapshot = { ...nextSnapshot, threads: nextThreads }
  }
  const shouldSwitch =
    !win.historyOnly &&
    switchIfSourceThreadId !== undefined &&
    win.threadId === switchIfSourceThreadId
  if (!shouldSwitch && nextSnapshot === win.anchorSnapshot) {
    return win
  }
  return moveInlineChatComposer(win, {
    ...win,
    ...(shouldSwitch ? { threadId: thread.threadId, sessionId: thread.sessionId } : {}),
    anchorSnapshot: nextSnapshot
  })
}

export function syncWindowAfterAnchorDeletion(
  win: InlineChatFloatingWindowState | null,
  hostId: ExecutionHostId,
  anchorId: string
): InlineChatFloatingWindowState | null {
  if (!win || win.hostId !== hostId) {
    return win
  }
  win = forgetInlineChatComposers(win, anchorId)
  if (win.mode === 'thread' && win.anchorId === anchorId) {
    return survivingInlineChatWindow(win)
  }
  if (win.mode === 'draft' && win.existingAnchorId === anchorId) {
    return detachInlineChatDraft(win)
  }
  return win
}

export function syncWindowAfterThreadDeletion(
  win: InlineChatFloatingWindowState | null,
  hostId: ExecutionHostId,
  anchorId: string,
  threadId: string,
  anchorDeleted: boolean
): InlineChatFloatingWindowState | null {
  if (!win || win.hostId !== hostId) {
    return win
  }
  if (anchorDeleted) {
    return syncWindowAfterAnchorDeletion(win, hostId, anchorId)
  }
  win = forgetInlineChatComposers(win, anchorId, threadId)
  if (win.mode === 'draft') {
    return win
  }
  if (win.anchorId !== anchorId) {
    return win
  }
  const remaining = win.anchorSnapshot
    ? win.anchorSnapshot.threads.filter((thread) => thread.threadId !== threadId)
    : []
  const nextSnapshot = win.anchorSnapshot
    ? remaining.length === win.anchorSnapshot.threads.length
      ? win.anchorSnapshot
      : { ...win.anchorSnapshot, threads: remaining }
    : null
  if (win.threadId === threadId) {
    const fallback = remaining[0]
    if (!fallback) {
      return survivingInlineChatWindow(win)
    }
    return moveInlineChatComposer(
      win,
      {
        ...win,
        threadId: fallback.threadId,
        sessionId: fallback.sessionId,
        anchorSnapshot: nextSnapshot
      },
      true
    )
  }
  return nextSnapshot === win.anchorSnapshot ? win : { ...win, anchorSnapshot: nextSnapshot }
}

export function syncWindowAfterAnchorMerge(
  win: InlineChatFloatingWindowState | null,
  hostId: ExecutionHostId,
  mergedFromAnchorId: string,
  survivingAnchorId: string,
  updatedAnchor?: ResolvedInlineAnchor | null,
  targetUpdate?: InlineChatWindowReanchorTarget,
  anchorFilePath = updatedAnchor?.anchorFilePath
): InlineChatFloatingWindowState | null {
  if (!win || win.hostId !== hostId) {
    return win
  }
  const slots = win.parkedComposers
  const parkedComposers = slots?.map((slot) =>
    retargetInlineChatThread(
      slot,
      mergedFromAnchorId,
      survivingAnchorId,
      updatedAnchor,
      targetUpdate
    )
  )
  if (parkedComposers?.some((item, index) => item !== slots?.[index])) {
    win = { ...win, parkedComposers }
  }
  if (win.mode === 'draft') {
    return retargetInlineChatDraft(
      win,
      mergedFromAnchorId,
      survivingAnchorId,
      targetUpdate,
      anchorFilePath
    )
  }
  if (win.parkedDraft) {
    const parkedDraft = retargetInlineChatDraft(
      win.parkedDraft,
      mergedFromAnchorId,
      survivingAnchorId,
      targetUpdate,
      anchorFilePath
    )
    if (parkedDraft !== win.parkedDraft) {
      win = { ...win, parkedDraft }
    }
  }
  return retargetInlineChatThread(
    win,
    mergedFromAnchorId,
    survivingAnchorId,
    updatedAnchor,
    targetUpdate
  )
}

export function syncWindowFromResolvedResult(
  win: InlineChatFloatingWindowState | null,
  hostId: ExecutionHostId,
  resolutionKey: string,
  result: ResolveInlineChatsForFileResult
): InlineChatFloatingWindowState | null {
  if (!win || win.mode !== 'thread' || win.hostId !== hostId) {
    return win
  }
  if (win.resolutionKey !== null && win.resolutionKey !== resolutionKey) {
    return win
  }
  const found =
    result.anchored.find((anchor) => anchor.anchorId === win.anchorId) ??
    result.unanchored.find((anchor) => anchor.anchorId === win.anchorId)
  if (!found) {
    return win
  }
  const hasActiveThread = found.threads.some((thread) => thread.threadId === win.threadId)
  if (!hasActiveThread) {
    const fallback = found.threads[0]
    if (!fallback) {
      return null
    }
    return moveInlineChatComposer(
      win,
      {
        ...win,
        threadId: fallback.threadId,
        sessionId: fallback.sessionId,
        anchorSnapshot: found
      },
      true
    )
  }
  if (areResolvedInlineAnchorsEqual(win.anchorSnapshot, found)) {
    return win
  }
  return { ...win, anchorSnapshot: found }
}

export function pruneHiddenByFile(
  hiddenByFile: HiddenByFileMap,
  transform: (
    entry: InlineChatRememberedFileWindow,
    fileId: string
  ) => InlineChatRememberedFileWindow | null
): HiddenByFileMap {
  let next: HiddenByFileMap | null = null
  for (const [fileId, entry] of Object.entries(hiddenByFile)) {
    const updated = transform(entry, fileId)
    if (updated === entry) {
      continue
    }
    next ??= { ...hiddenByFile }
    if (updated === null) {
      delete next[fileId]
    } else {
      next[fileId] = updated
    }
  }
  return next ?? hiddenByFile
}
