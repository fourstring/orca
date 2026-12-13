import type {
  InlineChatLineRange,
  InlineChatViewTarget,
  ResolvedInlineAnchor,
  ResolvedInlineAnchorStatus,
  ResolvedInlineChatThread
} from '../../../../../shared/inline-chat/inline-chat-types'
import type { InlineChatAnchorRect, InlineChatFloatingWindowState } from './inline-chat-store-types'

export function areInlineChatViewTargetsEqual(
  left: InlineChatViewTarget,
  right: InlineChatViewTarget
): boolean {
  if (left === right) {
    return true
  }
  if (left.kind !== right.kind) {
    return false
  }
  if (left.kind === 'commit' && right.kind === 'commit') {
    return left.commitSha === right.commitSha
  }
  if (left.kind === 'index' && right.kind === 'index') {
    return left.headSha === right.headSha
  }
  if (left.kind === 'working-tree' && right.kind === 'working-tree') {
    return left.headSha === right.headSha
  }
  return true
}

export function areInlineChatAnchorRectsEqual(
  left: InlineChatAnchorRect | null,
  right: InlineChatAnchorRect | null
): boolean {
  if (left === right) {
    return true
  }
  if (!left || !right) {
    return false
  }
  return (
    left.top === right.top &&
    left.left === right.left &&
    left.width === right.width &&
    left.height === right.height
  )
}

export function areInlineChatRangesEqual(
  left: InlineChatLineRange | null,
  right: InlineChatLineRange | null
): boolean {
  if (!left || !right) {
    return left === right
  }
  return (
    left.startLine === right.startLine &&
    left.startCol === right.startCol &&
    left.endLine === right.endLine &&
    left.endCol === right.endCol
  )
}

function areResolutionsEqual(
  left: ResolvedInlineAnchorStatus,
  right: ResolvedInlineAnchorStatus
): boolean {
  if (left.kind !== right.kind) {
    return false
  }
  if (left.kind === 'anchored' && right.kind === 'anchored') {
    return (
      left.currentStartLine === right.currentStartLine &&
      left.currentStartCol === right.currentStartCol &&
      left.currentEndLine === right.currentEndLine &&
      left.currentEndCol === right.currentEndCol
    )
  }
  return left.kind === 'unanchored' && right.kind === 'unanchored' && left.reason === right.reason
}

function areThreadsEqual(left: ResolvedInlineChatThread, right: ResolvedInlineChatThread): boolean {
  if (left === right) {
    return true
  }
  return (
    left.threadId === right.threadId &&
    left.anchorId === right.anchorId &&
    left.sessionId === right.sessionId &&
    left.parentThreadId === right.parentThreadId &&
    left.forkSourceItemId === right.forkSourceItemId &&
    left.forkKind === right.forkKind &&
    left.originWorkspaceId === right.originWorkspaceId &&
    left.originWorktreeIdentityKey === right.originWorktreeIdentityKey &&
    left.isForeignWorktree === right.isForeignWorktree &&
    left.agentId === right.agentId &&
    left.supportsPermissionMode === right.supportsPermissionMode &&
    left.liveState === right.liveState &&
    left.title === right.title &&
    left.messageCount === right.messageCount &&
    left.createdAt === right.createdAt &&
    left.updatedAt === right.updatedAt
  )
}

export function areResolvedInlineAnchorsEqual(
  left: ResolvedInlineAnchor | null,
  right: ResolvedInlineAnchor | null
): boolean {
  if (left === right) {
    return true
  }
  if (!left || !right) {
    return false
  }
  if (
    left.anchorId !== right.anchorId ||
    left.anchorKind !== right.anchorKind ||
    left.uncommittedSource !== right.uncommittedSource ||
    left.originCommitSha !== right.originCommitSha ||
    left.originCommitSubject !== right.originCommitSubject ||
    left.originCommitTimestamp !== right.originCommitTimestamp ||
    left.baseCommitSha !== right.baseCommitSha ||
    left.anchorFilePath !== right.anchorFilePath ||
    !areInlineChatRangesEqual(left.originalRange, right.originalRange) ||
    left.selectedRawText !== right.selectedRawText ||
    left.selectedVisibleText !== right.selectedVisibleText ||
    left.visibleTextOccurrence !== right.visibleTextOccurrence ||
    left.mdBlockStartLine !== right.mdBlockStartLine ||
    left.mdBlockEndLine !== right.mdBlockEndLine ||
    left.selectedLinesSha256 !== right.selectedLinesSha256 ||
    left.contextBefore !== right.contextBefore ||
    left.contextAfter !== right.contextAfter ||
    left.isFromHistoricalCommit !== right.isFromHistoricalCommit ||
    left.isAncestorCommit !== right.isAncestorCommit ||
    !areResolutionsEqual(left.resolution, right.resolution) ||
    left.threads.length !== right.threads.length
  ) {
    return false
  }
  return left.threads.every((thread, index) => areThreadsEqual(thread, right.threads[index]))
}

export function areFloatingWindowsEqual(
  left: InlineChatFloatingWindowState | null,
  right: InlineChatFloatingWindowState | null
): boolean {
  if (left === right) {
    return true
  }
  if (!left || !right || left.mode !== right.mode) {
    return false
  }
  if (
    left.hostId !== right.hostId ||
    left.worktree !== right.worktree ||
    left.worktreeId !== right.worktreeId ||
    left.fileId !== right.fileId ||
    left.filePath !== right.filePath ||
    !areInlineChatViewTargetsEqual(left.viewTarget, right.viewTarget) ||
    left.resolutionKey !== right.resolutionKey ||
    left.surfaceKind !== right.surfaceKind ||
    !areInlineChatAnchorRectsEqual(left.anchorRect, right.anchorRect)
  ) {
    return false
  }
  if (left.mode === 'thread' && right.mode === 'thread') {
    return (
      Boolean(left.historyOnly) === Boolean(right.historyOnly) &&
      left.anchorId === right.anchorId &&
      left.threadId === right.threadId &&
      left.sessionId === right.sessionId &&
      areResolvedInlineAnchorsEqual(left.anchorSnapshot, right.anchorSnapshot)
    )
  }
  if (left.mode === 'draft' && right.mode === 'draft') {
    return (
      left.draftId === right.draftId &&
      left.existingAnchorId === right.existingAnchorId &&
      left.reanchor === right.reanchor &&
      areInlineChatRangesEqual(left.range, right.range) &&
      left.selectedRawText === right.selectedRawText &&
      left.selectedVisibleText === right.selectedVisibleText &&
      left.visibleTextOccurrence === right.visibleTextOccurrence &&
      left.mdBlockStartLine === right.mdBlockStartLine &&
      left.mdBlockEndLine === right.mdBlockEndLine &&
      left.languageId === right.languageId &&
      left.isDiffOriginalSide === right.isDiffOriginalSide &&
      left.dirtyBuffer === right.dirtyBuffer
    )
  }
  return false
}
