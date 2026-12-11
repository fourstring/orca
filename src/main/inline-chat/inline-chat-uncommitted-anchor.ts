import type { ResolvedInlineAnchor } from '../../shared/inline-chat/inline-chat-types'
import type {
  InlineChatTextReadResult,
  InlineChatWindowHashCache
} from './inline-chat-anchor-fingerprint'
import {
  buildGitIndexBlobSpec,
  readDiskFileText,
  readGitBlobText,
  type InlineChatGitCommandOptions
} from './inline-chat-anchor-git-commands'
import type { InlineChatAnchorWithDetails } from './inline-chat-database-types'
import {
  buildResolvedInlineAnchor,
  extractLinesForFingerprintMatch,
  projectInlineChatThreads,
  resolveFingerprintAnchorStatus,
  type ResolveInlineChatThreadProjector
} from './inline-chat-folder-anchor'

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
