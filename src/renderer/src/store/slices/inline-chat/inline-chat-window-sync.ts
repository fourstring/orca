import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type {
  InlineChatThreadLiveState,
  InlineChatViewTarget,
  ResolvedInlineAnchor,
  ResolvedInlineChatThread,
  ResolveInlineChatsForFileResult
} from '../../../../../shared/inline-chat/inline-chat-types'
import { patchAnchorThread } from './inline-chat-resolution-patches'
import { areResolvedInlineAnchorsEqual } from './inline-chat-state-equality'
import type {
  InlineChatFloatingWindowState,
  InlineChatRememberedFileWindow
} from './inline-chat-store-types'

type HiddenByFileMap = Record<string, InlineChatRememberedFileWindow>

export type InlineChatWindowReanchorTarget = {
  filePath: string
  viewTarget: InlineChatViewTarget
  resolutionKey?: string | null
}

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
    switchIfSourceThreadId !== undefined && win.threadId === switchIfSourceThreadId
  if (!shouldSwitch && nextSnapshot === win.anchorSnapshot) {
    return win
  }
  return {
    ...win,
    ...(shouldSwitch ? { threadId: thread.threadId, sessionId: thread.sessionId } : {}),
    anchorSnapshot: nextSnapshot
  }
}

export function syncWindowAfterAnchorDeletion(
  win: InlineChatFloatingWindowState | null,
  hostId: ExecutionHostId,
  anchorId: string
): InlineChatFloatingWindowState | null {
  if (!win || win.hostId !== hostId) {
    return win
  }
  if (win.mode === 'thread' && win.anchorId === anchorId) {
    return null
  }
  if (win.mode === 'draft' && win.existingAnchorId === anchorId) {
    return { ...win, existingAnchorId: null }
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
  if (win.mode === 'draft') {
    return anchorDeleted && win.existingAnchorId === anchorId
      ? { ...win, existingAnchorId: null }
      : win
  }
  if (win.anchorId !== anchorId) {
    return win
  }
  if (anchorDeleted) {
    return null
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
      return null
    }
    return {
      ...win,
      threadId: fallback.threadId,
      sessionId: fallback.sessionId,
      anchorSnapshot: nextSnapshot
    }
  }
  return nextSnapshot === win.anchorSnapshot ? win : { ...win, anchorSnapshot: nextSnapshot }
}

export function retargetSnapshotAnchorId(
  snapshot: ResolvedInlineAnchor | null,
  survivingAnchorId: string
): ResolvedInlineAnchor | null {
  if (!snapshot || snapshot.anchorId === survivingAnchorId) {
    return snapshot
  }
  return {
    ...snapshot,
    anchorId: survivingAnchorId,
    threads: snapshot.threads.map((thread) =>
      thread.anchorId === survivingAnchorId ? thread : { ...thread, anchorId: survivingAnchorId }
    )
  }
}

export function syncWindowAfterAnchorMerge(
  win: InlineChatFloatingWindowState | null,
  hostId: ExecutionHostId,
  mergedFromAnchorId: string,
  survivingAnchorId: string,
  updatedAnchor?: ResolvedInlineAnchor | null,
  targetUpdate?: InlineChatWindowReanchorTarget
): InlineChatFloatingWindowState | null {
  if (!win || win.hostId !== hostId) {
    return win
  }
  if (win.mode === 'draft' && win.existingAnchorId === mergedFromAnchorId) {
    return { ...win, existingAnchorId: survivingAnchorId }
  }
  if (
    win.mode === 'thread' &&
    (win.anchorId === mergedFromAnchorId || win.anchorId === survivingAnchorId)
  ) {
    const nextSnapshot =
      updatedAnchor !== undefined
        ? updatedAnchor
        : retargetSnapshotAnchorId(win.anchorSnapshot, survivingAnchorId)
    const nextFilePath = targetUpdate?.filePath ?? win.filePath
    const nextViewTarget = targetUpdate?.viewTarget ?? win.viewTarget
    const nextResolutionKey =
      targetUpdate?.resolutionKey !== undefined ? targetUpdate.resolutionKey : win.resolutionKey
    if (
      win.anchorId === survivingAnchorId &&
      areResolvedInlineAnchorsEqual(win.anchorSnapshot, nextSnapshot) &&
      nextFilePath === win.filePath &&
      nextViewTarget === win.viewTarget &&
      nextResolutionKey === win.resolutionKey
    ) {
      return win
    }
    return {
      ...win,
      anchorId: survivingAnchorId,
      filePath: nextFilePath,
      viewTarget: nextViewTarget,
      resolutionKey: nextResolutionKey,
      anchorSnapshot: nextSnapshot
    }
  }
  return win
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
    return {
      ...win,
      threadId: fallback.threadId,
      sessionId: fallback.sessionId,
      anchorSnapshot: found
    }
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
