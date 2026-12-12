import type {
  InlineChatThreadLiveState,
  InlineChatUnanchoredReason,
  ResolvedInlineAnchor,
  ResolvedInlineAnchorStatus,
  ResolvedInlineChatThread
} from '../../../../shared/inline-chat/inline-chat-types'
import type { InlineChatCopy } from '@/i18n/inline-chat-copy'

export const MAX_THREAD_TREE_VISUAL_DEPTH = 4

export type InlineChatAnchorOriginInfo =
  | {
      kind: 'commit'
      shortSha: string
      fullSha: string
      subject: string | null
    }
  | {
      kind: 'uncommitted'
    }
  | {
      kind: 'folder'
    }

export type InlineChatThreadTreeRow = {
  anchorId: string
  thread: ResolvedInlineChatThread
  depth: number
  visualDepth: number
}

export type InlineChatThreadTreeGroup = {
  anchor: ResolvedInlineAnchor
  rangeLabel: string
  origin: InlineChatAnchorOriginInfo
  rows: InlineChatThreadTreeRow[]
}

export type InlineChatThreadTreeModel = {
  groups: InlineChatThreadTreeGroup[]
  showGroupHeaders: boolean
  totalThreads: number
  aggregateLiveState: InlineChatThreadLiveState
}

const LIVE_STATE_PRIORITY: Record<InlineChatThreadLiveState, number> = {
  idle: 0,
  working: 1,
  'waiting-approval': 2
}

function compareThreadsChronologically(
  left: ResolvedInlineChatThread,
  right: ResolvedInlineChatThread
): number {
  if (left.createdAt !== right.createdAt) {
    return left.createdAt - right.createdAt
  }
  if (left.threadId < right.threadId) {
    return -1
  }
  return left.threadId > right.threadId ? 1 : 0
}

export function formatInlineChatLineRange(startLine: number, endLine: number): string {
  return startLine === endLine ? `L${startLine}` : `L${startLine}–L${endLine}`
}

export function formatInlineChatAnchorLineRange(anchor: ResolvedInlineAnchor): string {
  if (anchor.resolution.kind === 'anchored') {
    return formatInlineChatLineRange(
      anchor.resolution.currentStartLine,
      anchor.resolution.currentEndLine
    )
  }
  return formatInlineChatLineRange(anchor.originalRange.startLine, anchor.originalRange.endLine)
}

export function getInlineChatAnchorOriginInfo(
  anchor: ResolvedInlineAnchor
): InlineChatAnchorOriginInfo {
  const trimmedSha = anchor.originCommitSha?.trim() ?? ''
  if (trimmedSha.length > 0) {
    const trimmedSubject = anchor.originCommitSubject?.trim() ?? ''
    return {
      kind: 'commit',
      shortSha: trimmedSha.slice(0, 7),
      fullSha: trimmedSha,
      subject: trimmedSubject.length > 0 ? trimmedSubject : null
    }
  }
  switch (anchor.anchorKind) {
    case 'commit':
    case 'uncommitted':
      return { kind: 'uncommitted' }
    case 'folder':
      return { kind: 'folder' }
  }
}

export function buildAnchorThreadTreeRows(
  anchorId: string,
  threads: readonly ResolvedInlineChatThread[],
  maxVisualDepth = MAX_THREAD_TREE_VISUAL_DEPTH
): InlineChatThreadTreeRow[] {
  if (threads.length === 0) {
    return []
  }

  const uniqueThreads: ResolvedInlineChatThread[] = []
  const seenIds = new Set<string>()
  for (const thread of threads) {
    if (!seenIds.has(thread.threadId)) {
      seenIds.add(thread.threadId)
      uniqueThreads.push(thread)
    }
  }

  const sortedThreads = uniqueThreads.toSorted(compareThreadsChronologically)
  const roots: ResolvedInlineChatThread[] = []
  const childrenByParent = new Map<string, ResolvedInlineChatThread[]>()

  for (const thread of sortedThreads) {
    const parentId = thread.parentThreadId
    if (parentId === null || parentId === thread.threadId || !seenIds.has(parentId)) {
      roots.push(thread)
      continue
    }
    const siblings = childrenByParent.get(parentId)
    if (siblings) {
      siblings.push(thread)
    } else {
      childrenByParent.set(parentId, [thread])
    }
  }

  const rows: InlineChatThreadTreeRow[] = []
  const visited = new Set<string>()
  const clampedMaxDepth = Math.max(0, maxVisualDepth)

  const visitSubtree = (root: ResolvedInlineChatThread): void => {
    const stack: { thread: ResolvedInlineChatThread; depth: number }[] = [
      { thread: root, depth: 0 }
    ]
    while (stack.length > 0) {
      const current = stack.pop()
      if (!current || visited.has(current.thread.threadId)) {
        continue
      }
      visited.add(current.thread.threadId)
      rows.push({
        anchorId,
        thread: current.thread,
        depth: current.depth,
        visualDepth: Math.min(current.depth, clampedMaxDepth)
      })
      const children = childrenByParent.get(current.thread.threadId)
      if (!children) {
        continue
      }
      for (let index = children.length - 1; index >= 0; index -= 1) {
        const child = children[index]
        if (child && !visited.has(child.threadId)) {
          stack.push({ thread: child, depth: current.depth + 1 })
        }
      }
    }
  }

  for (const root of roots) {
    visitSubtree(root)
  }

  // Fallback for malformed parent cycles with no root node.
  for (const thread of sortedThreads) {
    if (!visited.has(thread.threadId)) {
      visitSubtree(thread)
    }
  }

  return rows
}

export function countInlineChatThreads(
  anchors: readonly Pick<ResolvedInlineAnchor, 'threads'>[]
): number {
  let total = 0
  for (const anchor of anchors) {
    total += anchor.threads.length
  }
  return total
}

export function getHighestPriorityInlineChatLiveState(
  threads: readonly Pick<ResolvedInlineChatThread, 'liveState'>[]
): InlineChatThreadLiveState {
  let highest: InlineChatThreadLiveState = 'idle'
  for (const thread of threads) {
    if (LIVE_STATE_PRIORITY[thread.liveState] > LIVE_STATE_PRIORITY[highest]) {
      highest = thread.liveState
      if (highest === 'waiting-approval') {
        break
      }
    }
  }
  return highest
}

export function getHighestPriorityInlineChatLiveStateForAnchors(
  anchors: readonly Pick<ResolvedInlineAnchor, 'threads'>[]
): InlineChatThreadLiveState {
  let highest: InlineChatThreadLiveState = 'idle'
  for (const anchor of anchors) {
    const candidate = getHighestPriorityInlineChatLiveState(anchor.threads)
    if (LIVE_STATE_PRIORITY[candidate] > LIVE_STATE_PRIORITY[highest]) {
      highest = candidate
      if (highest === 'waiting-approval') {
        break
      }
    }
  }
  return highest
}

export function buildInlineChatThreadTree(
  anchors: readonly ResolvedInlineAnchor[],
  maxVisualDepth = MAX_THREAD_TREE_VISUAL_DEPTH
): InlineChatThreadTreeModel {
  const groups: InlineChatThreadTreeGroup[] = anchors.map((anchor) => ({
    anchor,
    rangeLabel: formatInlineChatAnchorLineRange(anchor),
    origin: getInlineChatAnchorOriginInfo(anchor),
    rows: buildAnchorThreadTreeRows(anchor.anchorId, anchor.threads, maxVisualDepth)
  }))

  let totalThreads = 0
  let aggregateLiveState: InlineChatThreadLiveState = 'idle'
  for (const group of groups) {
    totalThreads += group.rows.length
    for (const row of group.rows) {
      if (LIVE_STATE_PRIORITY[row.thread.liveState] > LIVE_STATE_PRIORITY[aggregateLiveState]) {
        aggregateLiveState = row.thread.liveState
      }
    }
  }

  return {
    groups,
    showGroupHeaders: anchors.length > 1,
    totalThreads,
    aggregateLiveState
  }
}

export function getInlineChatUnanchoredReasonLabel(
  reason: InlineChatUnanchoredReason,
  copy: InlineChatCopy
): string {
  switch (reason) {
    case 'modified-in-commit':
      return copy.reason.modifiedInCommit
    case 'deleted-in-commit':
      return copy.reason.deletedInCommit
    case 'modified-in-working-tree':
      return copy.reason.modifiedInWorkingTree
    case 'commit-missing':
      return copy.reason.commitMissing
    case 'uncommitted-modified':
      return copy.reason.uncommittedModified
    case 'folder-content-changed':
      return copy.reason.folderContentChanged
  }
}

export function getInlineChatUnanchoredReasonCopy(
  status: ResolvedInlineAnchorStatus,
  copy: InlineChatCopy
): string | null {
  if (status.kind !== 'unanchored') {
    return null
  }
  return getInlineChatUnanchoredReasonLabel(status.reason, copy)
}

export function collectInlineChatTreeThreadIds(model: InlineChatThreadTreeModel): Set<string> {
  const ids = new Set<string>()
  for (const group of model.groups) {
    for (const row of group.rows) {
      ids.add(row.thread.threadId)
    }
  }
  return ids
}
