import { splitNormalizedLines } from '../../shared/inline-chat/git-hunk-line-mapper'
import type {
  ResolvedInlineAnchor,
  ResolvedInlineAnchorStatus,
  ResolvedInlineChatThread
} from '../../shared/inline-chat/inline-chat-types'
import {
  relocateAnchorByHashAndContext,
  type InlineChatTextReadResult,
  type InlineChatWindowHashCache
} from './inline-chat-anchor-fingerprint'
import {
  readDiskFileText,
  buildGitIndexBlobSpec,
  readGitBlobText,
  type InlineChatGitCommandOptions
} from './inline-chat-anchor-git-commands'
import type {
  InlineChatAnchorRecord,
  InlineChatAnchorWithDetails,
  InlineChatThreadRecord
} from './inline-chat-database-types'

export type ResolveInlineChatThreadInput = {
  thread: InlineChatThreadRecord
  currentWorktreeIdentityKey: string | null
}

/** Projects a persisted thread row into a ResolvedInlineChatThread (or null to drop cleaned-up rows). */
export type ResolveInlineChatThreadProjector = (
  input: ResolveInlineChatThreadInput
) => ResolvedInlineChatThread | null

export function defaultProjectInlineChatThread(
  input: ResolveInlineChatThreadInput
): ResolvedInlineChatThread {
  const { thread, currentWorktreeIdentityKey } = input
  return {
    threadId: thread.id,
    anchorId: thread.anchorId,
    sessionId: thread.sessionId,
    parentThreadId: thread.parentThreadId,
    forkSourceItemId: thread.forkSourceItemId,
    forkKind: thread.forkKind,
    originWorkspaceId: thread.originWorkspaceId,
    originWorktreeIdentityKey: thread.originWorktreeIdentityKey,
    isForeignWorktree:
      currentWorktreeIdentityKey !== null &&
      thread.originWorktreeIdentityKey !== currentWorktreeIdentityKey,
    agentId: '',
    supportsPermissionMode: false,
    liveState: 'idle',
    title: thread.title,
    messageCount: 0,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt
  }
}

export function projectInlineChatThreads(
  threads: readonly InlineChatThreadRecord[],
  currentWorktreeIdentityKey: string | null,
  projector?: ResolveInlineChatThreadProjector
): ResolvedInlineChatThread[] | null {
  const project = projector ?? defaultProjectInlineChatThread
  const projected: ResolvedInlineChatThread[] = []
  for (const thread of threads) {
    const item = project({ thread, currentWorktreeIdentityKey })
    if (item !== null) {
      projected.push(item)
    }
  }
  if (threads.length > 0 && projected.length === 0) {
    return null
  }
  return projected
}

export function buildResolvedInlineAnchor(
  anchor: InlineChatAnchorRecord,
  resolution: ResolvedInlineAnchorStatus,
  flags: { isFromHistoricalCommit: boolean; isAncestorCommit: boolean },
  threads: ResolvedInlineChatThread[]
): ResolvedInlineAnchor {
  const includeFingerprint = anchor.anchorKind !== 'commit'
  return {
    anchorId: anchor.id,
    anchorKind: anchor.anchorKind,
    uncommittedSource: anchor.uncommittedSource,
    originCommitSha: anchor.originCommitSha,
    originCommitSubject: anchor.originCommitSubject,
    originCommitTimestamp: anchor.originCommitTimestamp,
    baseCommitSha: anchor.baseCommitSha,
    anchorFilePath: anchor.anchorFilePath,
    originalRange: {
      startLine: anchor.startLine,
      startCol: anchor.startCol,
      endLine: anchor.endLine,
      endCol: anchor.endCol
    },
    selectedRawText: anchor.selectedRawText,
    selectedVisibleText: anchor.selectedVisibleText,
    visibleTextOccurrence: anchor.visibleTextOccurrence,
    mdBlockStartLine: anchor.mdBlockStartLine,
    mdBlockEndLine: anchor.mdBlockEndLine,
    ...(includeFingerprint
      ? {
          selectedLinesSha256: anchor.selectedLinesSha256,
          contextBefore: anchor.contextBefore,
          contextAfter: anchor.contextAfter
        }
      : {}),
    isFromHistoricalCommit: flags.isFromHistoricalCommit,
    isAncestorCommit: flags.isAncestorCommit,
    resolution,
    threads
  }
}

export function resolveFingerprintAnchorStatus(
  anchor: InlineChatAnchorRecord,
  sourceLines: readonly string[] | null,
  unanchoredReason: 'folder-content-changed' | 'uncommitted-modified',
  windowHashCache?: InlineChatWindowHashCache
): ResolvedInlineAnchorStatus {
  if (!sourceLines) {
    return { kind: 'unanchored', reason: unanchoredReason }
  }
  const relocated = relocateAnchorByHashAndContext(
    sourceLines,
    {
      startLine: anchor.startLine,
      startCol: anchor.startCol,
      endLine: anchor.endLine,
      endCol: anchor.endCol,
      selectedLinesSha256: anchor.selectedLinesSha256,
      contextBefore: anchor.contextBefore,
      contextAfter: anchor.contextAfter
    },
    windowHashCache
  )
  if (!relocated) {
    return { kind: 'unanchored', reason: unanchoredReason }
  }
  return {
    kind: 'anchored',
    currentStartLine: relocated.startLine,
    currentStartCol: relocated.startCol,
    currentEndLine: relocated.endLine,
    currentEndCol: relocated.endCol
  }
}

export function extractLinesForFingerprintMatch(source: InlineChatTextReadResult): string[] | null {
  if (source.kind === 'text') {
    return splitNormalizedLines(source.text)
  }
  if (source.kind === 'lossy-or-binary' && !source.invalidUtf8) {
    return splitNormalizedLines(source.fallbackText)
  }
  return null
}

export async function resolveFolderAnchorsForFile(params: {
  repoRoot: string
  anchorFilePath: string
  items: readonly InlineChatAnchorWithDetails[]
  currentWorktreeIdentityKey: string | null
  wslDistro?: string
  platform?: NodeJS.Platform
  projectThread?: ResolveInlineChatThreadProjector
}): Promise<{ anchored: ResolvedInlineAnchor[]; unanchored: ResolvedInlineAnchor[] }> {
  const matching = params.items.filter(
    (item) =>
      item.anchor.anchorKind === 'folder' && item.anchor.anchorFilePath === params.anchorFilePath
  )
  if (matching.length === 0) {
    return { anchored: [], unanchored: [] }
  }

  const diskResult = await readDiskFileText(params.repoRoot, params.anchorFilePath, {
    ...(params.wslDistro ? { wslDistro: params.wslDistro } : {}),
    ...(params.platform ? { platform: params.platform } : {})
  })
  const diskLines = extractLinesForFingerprintMatch(diskResult)
  const windowHashCache: InlineChatWindowHashCache = new Map()
  const anchored: ResolvedInlineAnchor[] = []
  const unanchored: ResolvedInlineAnchor[] = []

  for (const item of matching) {
    const threads = projectInlineChatThreads(
      item.threads,
      params.currentWorktreeIdentityKey,
      params.projectThread
    )
    if (!threads) {
      continue
    }
    const resolution = resolveFingerprintAnchorStatus(
      item.anchor,
      diskLines,
      'folder-content-changed',
      windowHashCache
    )
    const resolved = buildResolvedInlineAnchor(
      item.anchor,
      resolution,
      { isFromHistoricalCommit: false, isAncestorCommit: true },
      threads
    )
    if (resolution.kind === 'anchored') {
      anchored.push(resolved)
    } else {
      unanchored.push(resolved)
    }
  }
  return { anchored, unanchored }
}

/** Resolve own-worktree uncommitted anchors against either Git Index (`:0:<path>`) or disk. */
export async function resolveUncommittedAnchorsForView(params: {
  repoRoot: string
  repoCommonDirKey: string
  anchorFilePath: string
  workingTreeOldPath: string | null
  viewKind: 'index' | 'working-tree'
  currentWorktreeKey: string | null
  items: readonly InlineChatAnchorWithDetails[]
  existingLiveSource: InlineChatTextReadResult | null
  gitOptions: InlineChatGitCommandOptions
  projectThread?: ResolveInlineChatThreadProjector
}): Promise<{ anchored: ResolvedInlineAnchor[]; unanchored: ResolvedInlineAnchor[] }> {
  if (!params.currentWorktreeKey) {
    return { anchored: [], unanchored: [] }
  }
  const matching = params.items.filter((item) => {
    const { anchor } = item
    if (anchor.anchorKind !== 'uncommitted') {
      return false
    }
    if (
      anchor.ownerWorktreeKey !== params.currentWorktreeKey ||
      anchor.repoCommonDirKey !== params.repoCommonDirKey
    ) {
      return false
    }
    return (
      anchor.anchorFilePath === params.anchorFilePath ||
      (params.workingTreeOldPath !== null && anchor.anchorFilePath === params.workingTreeOldPath)
    )
  })
  if (matching.length === 0) {
    return { anchored: [], unanchored: [] }
  }

  const hasActive = matching.some((item) => item.anchor.uncommittedState !== 'orphaned')
  let sourceLines: string[] | null = null
  if (hasActive) {
    const liveSource =
      params.existingLiveSource ??
      (params.viewKind === 'index'
        ? await readGitBlobText(
            params.repoRoot,
            buildGitIndexBlobSpec(params.anchorFilePath),
            params.gitOptions
          )
        : await readDiskFileText(params.repoRoot, params.anchorFilePath, {
            wslDistro: params.gitOptions.wslDistro
          }))
    sourceLines = extractLinesForFingerprintMatch(liveSource)
  }

  const windowHashCache: InlineChatWindowHashCache = new Map()
  const anchored: ResolvedInlineAnchor[] = []
  const unanchored: ResolvedInlineAnchor[] = []
  for (const item of matching) {
    const threads = projectInlineChatThreads(
      item.threads,
      params.currentWorktreeKey,
      params.projectThread
    )
    if (!threads) {
      continue
    }
    const resolution =
      item.anchor.uncommittedState === 'orphaned'
        ? ({ kind: 'unanchored', reason: 'uncommitted-modified' } as const)
        : resolveFingerprintAnchorStatus(
            item.anchor,
            sourceLines,
            'uncommitted-modified',
            windowHashCache
          )
    const resolved = buildResolvedInlineAnchor(
      item.anchor,
      resolution,
      { isFromHistoricalCommit: false, isAncestorCommit: true },
      threads
    )
    if (resolution.kind === 'anchored') {
      anchored.push(resolved)
    } else {
      unanchored.push(resolved)
    }
  }
  return { anchored, unanchored }
}
