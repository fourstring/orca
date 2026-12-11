import { splitNormalizedLines } from '../../shared/inline-chat/git-hunk-line-mapper'
import type { InlineChatUncommittedSource } from '../../shared/inline-chat/inline-chat-types'
import type { InlineChatWindowHashCache } from './inline-chat-anchor-fingerprint'
import {
  buildGitBlobSpec,
  buildGitIndexBlobSpec,
  isGitCommitAncestor,
  readCommitMetadata,
  readDiskFileText,
  readGitBlobText,
  type InlineChatCommitMetadata
} from './inline-chat-anchor-git-commands'
import type { InlineChatPromoteUncommittedContext } from './inline-chat-anchor-resolver-hooks'
import { extractLinesForFingerprintMatch } from './inline-chat-folder-anchor'
import {
  isCommitReachableFromLocalBranch,
  readCommitChainChanges,
  readRecentHeadReflogShas,
  readStagedDiffChanges
} from './inline-chat-uncommitted-git-history'
import {
  findStagedRenameTarget,
  type GitCommitChainSnapshot,
  type GitCommitPathChange
} from './inline-chat-uncommitted-history-parser'

export type CachedParsedLines = {
  lines: string[] | null
  windowHashCache: InlineChatWindowHashCache
}

export type PromotionRunState = {
  context: InlineChatPromoteUncommittedContext
  headSha: string
  maxCommitScan: number
  maxReflogEntries: number
  blobLinesCache: Map<string, Promise<CachedParsedLines>>
  liveLinesCache: Map<string, Promise<CachedParsedLines>>
  chainCache: Map<string, Promise<GitCommitChainSnapshot>>
  ancestorCache: Map<string, Promise<boolean>>
  commitMetadataCache: Map<string, Promise<InlineChatCommitMetadata | null>>
  localBranchReachableCache: Map<string, Promise<boolean>>
  stagedDiffChangesPromise: Promise<GitCommitPathChange[] | null> | null
  reflogShasPromise: Promise<string[]> | null
  reflogTipsByBaseCache: Map<string, Promise<string[]>>
  reachableSiblingTipsByBaseCache: Map<string, Promise<string[]>>
}

export function createPromotionRunState(
  context: InlineChatPromoteUncommittedContext,
  headSha: string,
  maxCommitScan: number,
  maxReflogEntries: number
): PromotionRunState {
  return {
    context,
    headSha,
    maxCommitScan,
    maxReflogEntries,
    blobLinesCache: new Map(),
    liveLinesCache: new Map(),
    chainCache: new Map(),
    ancestorCache: new Map(),
    commitMetadataCache: new Map(),
    localBranchReachableCache: new Map(),
    stagedDiffChangesPromise: null,
    reflogShasPromise: null,
    reflogTipsByBaseCache: new Map(),
    reachableSiblingTipsByBaseCache: new Map()
  }
}

export function getOrLoadCommitBlobLines(
  state: PromotionRunState,
  commitSha: string,
  filePath: string
): Promise<CachedParsedLines> {
  const key = `${commitSha}\0${filePath}`
  const existing = state.blobLinesCache.get(key)
  if (existing) {
    return existing
  }
  // Require lossless `text` blobs for commit promotion to stay consistent with T1.6a commit classification.
  const promise = readGitBlobText(
    state.context.repoIdentity.repoRoot,
    buildGitBlobSpec(commitSha, filePath),
    state.context.gitOptions
  ).then((result) => ({
    lines: result.kind === 'text' ? splitNormalizedLines(result.text) : null,
    windowHashCache: new Map<number, readonly string[]>()
  }))
  state.blobLinesCache.set(key, promise)
  return promise
}

export function getOrLoadLiveSourceLines(
  state: PromotionRunState,
  source: InlineChatUncommittedSource,
  filePath: string
): Promise<CachedParsedLines> {
  const key = `${source}\0${filePath}`
  const existing = state.liveLinesCache.get(key)
  if (existing) {
    return existing
  }
  const { repoIdentity, gitOptions } = state.context
  const wslDistro = repoIdentity.wslDistro ?? gitOptions.wslDistro
  const readPromise =
    source === 'index'
      ? readGitBlobText(repoIdentity.repoRoot, buildGitIndexBlobSpec(filePath), gitOptions)
      : readDiskFileText(repoIdentity.repoRoot, filePath, wslDistro ? { wslDistro } : {})
  const promise = readPromise.then((result) => ({
    lines: extractLinesForFingerprintMatch(result),
    windowHashCache: new Map<number, readonly string[]>()
  }))
  state.liveLinesCache.set(key, promise)
  return promise
}

export function getOrLoadCommitChain(
  state: PromotionRunState,
  baseCommitSha: string | null,
  tipSha: string
): Promise<GitCommitChainSnapshot> {
  const key = `${baseCommitSha ?? 'NULL'}\0${tipSha}`
  const existing = state.chainCache.get(key)
  if (existing) {
    return existing
  }
  const promise = readCommitChainChanges(
    state.context.repoIdentity.repoRoot,
    baseCommitSha,
    tipSha,
    state.maxCommitScan,
    state.context.gitOptions
  )
  state.chainCache.set(key, promise)
  return promise
}

export function getOrLoadIsCommitAncestor(
  state: PromotionRunState,
  ancestorSha: string,
  descendantSha: string
): Promise<boolean> {
  const key = `${ancestorSha}\0${descendantSha}`
  const existing = state.ancestorCache.get(key)
  if (existing) {
    return existing
  }
  const promise = isGitCommitAncestor(
    state.context.repoIdentity.repoRoot,
    ancestorSha,
    descendantSha,
    state.context.gitOptions
  )
  state.ancestorCache.set(key, promise)
  return promise
}

export function getOrLoadCommitMetadata(
  state: PromotionRunState,
  commitSha: string
): Promise<InlineChatCommitMetadata | null> {
  const existing = state.commitMetadataCache.get(commitSha)
  if (existing) {
    return existing
  }
  const promise = readCommitMetadata(
    state.context.repoIdentity.repoRoot,
    commitSha,
    state.context.gitOptions
  )
  state.commitMetadataCache.set(commitSha, promise)
  return promise
}

export function getOrLoadIsCommitReachableFromLocalBranch(
  state: PromotionRunState,
  commitSha: string
): Promise<boolean> {
  const existing = state.localBranchReachableCache.get(commitSha)
  if (existing) {
    return existing
  }
  const promise = isCommitReachableFromLocalBranch(
    state.context.repoIdentity.repoRoot,
    commitSha,
    state.context.gitOptions
  )
  state.localBranchReachableCache.set(commitSha, promise)
  return promise
}

function getOrLoadReflogShas(state: PromotionRunState): Promise<string[]> {
  if (!state.reflogShasPromise) {
    state.reflogShasPromise = readRecentHeadReflogShas(
      state.context.repoIdentity.repoRoot,
      state.maxReflogEntries,
      state.context.gitOptions
    )
  }
  return state.reflogShasPromise
}

export function getOrLoadReflogTipsForBase(
  state: PromotionRunState,
  baseCommitSha: string
): Promise<string[]> {
  const existing = state.reflogTipsByBaseCache.get(baseCommitSha)
  if (existing) {
    return existing
  }
  const promise = (async (): Promise<string[]> => {
    const reflogShas = await getOrLoadReflogShas(state)
    const candidates = reflogShas.filter((sha) => sha !== state.headSha && sha !== baseCommitSha)
    if (candidates.length === 0) {
      return []
    }
    const ancestorFlags = await Promise.all(
      candidates.map((sha) => getOrLoadIsCommitAncestor(state, baseCommitSha, sha))
    )
    return candidates.filter((_, index) => ancestorFlags[index])
  })()
  state.reflogTipsByBaseCache.set(baseCommitSha, promise)
  return promise
}

async function pruneRedundantAncestorTips(
  state: PromotionRunState,
  tips: readonly string[]
): Promise<string[]> {
  if (tips.length <= 1) {
    return [...tips]
  }
  const pairs: { earlierIndex: number; laterIndex: number }[] = []
  for (let laterIndex = 1; laterIndex < tips.length; laterIndex += 1) {
    for (let earlierIndex = 0; earlierIndex < laterIndex; earlierIndex += 1) {
      pairs.push({ earlierIndex, laterIndex })
    }
  }
  const flags = await Promise.all(
    pairs.map(({ earlierIndex, laterIndex }) =>
      getOrLoadIsCommitAncestor(state, tips[laterIndex], tips[earlierIndex])
    )
  )
  const redundant = new Set<number>()
  for (let index = 0; index < pairs.length; index += 1) {
    if (flags[index]) {
      redundant.add(pairs[index].laterIndex)
    }
  }
  return tips.filter((_, index) => !redundant.has(index))
}

/** Return pruned, local-branch-reachable reflog tips descended from `baseCommitSha` that are not ancestors of `headSha`. */
export function getOrLoadReachableSiblingTipsForBase(
  state: PromotionRunState,
  baseCommitSha: string
): Promise<string[]> {
  const existing = state.reachableSiblingTipsByBaseCache.get(baseCommitSha)
  if (existing) {
    return existing
  }
  const promise = (async (): Promise<string[]> => {
    const prevTips = await getOrLoadReflogTipsForBase(state, baseCommitSha)
    if (prevTips.length === 0) {
      return []
    }
    const checks = await Promise.all(
      prevTips.map(async (sha) => ({
        sha,
        isHeadAncestor: await getOrLoadIsCommitAncestor(state, sha, state.headSha),
        isBranchReachable: await getOrLoadIsCommitReachableFromLocalBranch(state, sha)
      }))
    )
    const reachableNonHead = checks
      .filter((entry) => !entry.isHeadAncestor && entry.isBranchReachable)
      .map((entry) => entry.sha)
    return pruneRedundantAncestorTips(state, reachableNonHead)
  })()
  state.reachableSiblingTipsByBaseCache.set(baseCommitSha, promise)
  return promise
}

function getOrLoadStagedDiffChanges(
  state: PromotionRunState
): Promise<GitCommitPathChange[] | null> {
  if (!state.stagedDiffChangesPromise) {
    state.stagedDiffChangesPromise = readStagedDiffChanges(
      state.context.repoIdentity.repoRoot,
      state.headSha,
      state.context.gitOptions
    )
  }
  return state.stagedDiffChangesPromise
}

export async function getOrLoadStagedRenamesForPaths(
  state: PromotionRunState,
  sourcePaths: readonly string[]
): Promise<string[]> {
  const changes = await getOrLoadStagedDiffChanges(state)
  if (!changes) {
    return []
  }
  const targets: string[] = []
  const seen = new Set<string>(sourcePaths)
  for (const sourcePath of sourcePaths) {
    const target = findStagedRenameTarget(changes, sourcePath)
    if (target && !seen.has(target)) {
      seen.add(target)
      targets.push(target)
    }
  }
  return targets
}
