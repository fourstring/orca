export type InlineChatAnchorKind = 'commit' | 'uncommitted' | 'folder'

export type InlineChatUncommittedState = 'active' | 'orphaned'

export type InlineChatUncommittedSource = 'working-tree' | 'index'

export type InlineChatForkKind = 'root' | 'native-fork' | 'cross-worktree-branch'

export type InlineChatThreadLiveState = 'idle' | 'working' | 'waiting-approval'

export type InlineChatViewTarget =
  | { kind: 'commit'; commitSha: string }
  | { kind: 'index'; headSha: string | null }
  | { kind: 'working-tree'; headSha: string | null }
  | { kind: 'folder' }

/** 1-based inclusive line numbers and 1-based half-open column range [startCol, endCol). */
export type InlineChatLineRange = {
  startLine: number
  startCol: number
  endLine: number
  endCol: number
}

/** Compact -U0 line diff hunk from disk baseline to unsaved editor buffer. */
export type InlineChatLineDiffHunk = {
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
}

export type InlineChatDirtyBufferPayload =
  | {
      kind: 'full'
      content: string
    }
  | {
      kind: 'hunks'
      hunks: InlineChatLineDiffHunk[]
      selectedLines: string[]
      contextBefore: string
      contextAfter: string
    }

export type InlineChatCapabilities = {
  supported: boolean
  supportsIndexProof?: boolean
  supportsContentProof?: boolean
  reason?: 'sqlite-unavailable'
}

export type InlineChatRepoIdentitySummary =
  | {
      kind: 'git'
      repoCommonDirKey: string
      remoteKeys: string[]
    }
  | {
      kind: 'folder'
      repoCommonDirKey: string
      remoteKeys: []
    }
  | {
      kind: 'unavailable'
      reason: 'wsl-skipped' | 'git-timeout' | 'git-error'
    }

export type InlineChatUnanchoredReason =
  | 'modified-in-commit'
  | 'deleted-in-commit'
  | 'modified-in-working-tree'
  | 'commit-missing'
  | 'uncommitted-modified'
  | 'folder-content-changed'

export type ResolvedInlineAnchorStatus =
  | {
      kind: 'anchored'
      currentStartLine: number
      currentStartCol: number
      currentEndLine: number
      currentEndCol: number
    }
  | {
      kind: 'unanchored'
      reason: InlineChatUnanchoredReason
    }

export type ResolvedInlineChatThread = {
  threadId: string
  anchorId: string
  sessionId: string
  parentThreadId: string | null
  forkSourceItemId: string | null
  forkKind: InlineChatForkKind
  originWorkspaceId: string
  originWorktreeIdentityKey: string
  isForeignWorktree: boolean
  agentId: string
  supportsPermissionMode: boolean
  liveState: InlineChatThreadLiveState
  title: string
  messageCount: number
  createdAt: number
  updatedAt: number
}

export type ResolvedInlineAnchor = {
  anchorId: string
  anchorKind: InlineChatAnchorKind
  uncommittedSource: InlineChatUncommittedSource | null
  originCommitSha: string | null
  originCommitSubject: string | null
  originCommitTimestamp: number | null
  baseCommitSha: string | null
  anchorFilePath: string
  originalRange: InlineChatLineRange
  selectedRawText: string
  selectedVisibleText: string | null
  visibleTextOccurrence: number | null
  mdBlockStartLine: number | null
  mdBlockEndLine: number | null
  /** Populated for uncommitted and folder anchors so the renderer can re-locate them in unsaved editBuffers. */
  selectedLinesSha256?: string
  contextBefore?: string
  contextAfter?: string
  isFromHistoricalCommit: boolean
  isAncestorCommit: boolean
  resolution: ResolvedInlineAnchorStatus
  threads: ResolvedInlineChatThread[]
}

export type ResolveInlineChatsForFileResult = {
  repoIdentity: InlineChatRepoIdentitySummary
  anchored: ResolvedInlineAnchor[]
  unanchored: ResolvedInlineAnchor[]
  hasHiddenNonAncestorUnanchored: boolean
  renameLimitExceeded: boolean
  renameLookupTimedOut: boolean
}

export type InlineChatReanchorHistoryEntry = {
  previousAnchorKind: InlineChatAnchorKind
  previousOriginCommitSha: string | null
  previousBaseCommitSha: string | null
  previousAnchorFilePath: string
  previousRange: InlineChatLineRange
  reanchoredAt: number
}

export type InlineChatCreateResult = {
  anchor: ResolvedInlineAnchor
  thread: ResolvedInlineChatThread
}

export type InlineChatForkResult = {
  thread: ResolvedInlineChatThread
}

export type InlineChatReanchorResult = {
  anchor: ResolvedInlineAnchor
  mergedFromAnchorId: string | null
}

export type InlineChatDeleteRefusedReason = 'unavailable' | 'group' | 'home' | 'workers'

export type InlineChatDeleteResult =
  | { outcome: 'deleted'; deletedAnchorId?: string }
  | { outcome: 'refused'; reason: InlineChatDeleteRefusedReason }

type InlineChatEventScope = {
  repoCommonDirKey: string
  remoteKeys: string[]
}

export type InlineChatSubscriptionEvent =
  | (InlineChatEventScope & {
      type: 'anchorCreated'
      anchorId: string
      anchorFilePath: string
      anchorKind: InlineChatAnchorKind
    })
  | (InlineChatEventScope & {
      type: 'anchorUpdated'
      anchorId: string
      anchorFilePath: string
      previousAnchorFilePath?: string
      mergedFromAnchorId?: string
    })
  | (InlineChatEventScope & {
      type: 'anchorPromoted'
      anchorId: string
      mergedFromAnchorId?: string
      anchorFilePath: string
      originCommitSha: string
    })
  | (InlineChatEventScope & {
      type: 'anchorDeleted'
      anchorId: string
      anchorFilePath: string
    })
  | (InlineChatEventScope & {
      type: 'threadCreated'
      anchorId: string
      anchorFilePath: string
      threadId: string
      sessionId: string
      parentThreadId: string | null
      forkKind: InlineChatForkKind
    })
  | (InlineChatEventScope & {
      type: 'threadUpdated'
      anchorId: string
      threadId: string
      sessionId: string
      title?: string
      messageCount?: number
      updatedAt: number
    })
  | (InlineChatEventScope & {
      type: 'threadDeleted'
      anchorId: string
      threadId: string
      sessionId: string
      anchorDeleted: boolean
    })
  | (InlineChatEventScope & {
      type: 'threadLiveStateChanged'
      anchorId: string
      threadId: string
      sessionId: string
      liveState: InlineChatThreadLiveState
    })
