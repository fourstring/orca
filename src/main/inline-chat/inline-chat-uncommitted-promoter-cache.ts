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
  hasInProgressWorktreeGitOperation,
  isCommitReachableFromLocalBranch,
  readCommitChainChanges,
  readRecentHeadReflogShas,
  readStagedDiffChanges,
  type StagedDiffChangesResult
} from './inline-chat-uncommitted-git-history'
import {
  findStagedRenameTarget,
  type GitCommitChainSnapshot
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
  stagedDiffChangesPromise: Promise<StagedDiffChangesResult> | null
  inProgressOperationPromise: Promise<boolean> | null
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
    inProgressOperationPromise: null,
    reflogShasPromise: null,
    reflogTipsByBaseCache: new Map(),
    reachableSiblingTipsByBaseCache: new Map()
  }
}

function memoizeRunPromise<T>(
  cache: Map<string, Promise<T>>,
  key: string,
  create: () => Promise<T>
): Promise<T> {
  const existing = cache.get(key)
  if (existing) {
    return existing
  }
  const promise = create()
  cache.set(key, promise)
  return promise
}

export function getOrLoadCommitBlobLines(
  state: PromotionRunState,
  commitSha: string,
  filePath: string
): Promise<CachedParsedLines> {
  return memoizeRunPromise(state.blobLinesCache, `${commitSha}\0${filePath}`, () =>
    // Require lossless `text` blobs for commit promotion to stay consistent with T1.6a commit classification.
    readGitBlobText(
      state.context.repoIdentity.repoRoot,
      buildGitBlobSpec(commitSha, filePath),
      state.context.gitOptions
    ).then((result) => ({
      lines: result.kind === 'text' ? splitNormalizedLines(result.text) : null,
      windowHashCache: new Map<number, readonly string[]>()
    }))
  )
}

export function getOrLoadLiveSourceLines(
  state: PromotionRunState,
  source: InlineChatUncommittedSource,
  filePath: string
): Promise<CachedParsedLines> {
  return memoizeRunPromise(state.liveLinesCache, `${source}\0${filePath}`, () => {
    const { repoIdentity, gitOptions } = state.context
    const wslDistro = repoIdentity.wslDistro ?? gitOptions.wslDistro
    const readPromise =
      source === 'index'
        ? readGitBlobText(repoIdentity.repoRoot, buildGitIndexBlobSpec(filePath), gitOptions)
        : readDiskFileText(repoIdentity.repoRoot, filePath, wslDistro ? { wslDistro } : {})
    return readPromise.then((result) => ({
      lines: extractLinesForFingerprintMatch(result),
      windowHashCache: new Map<number, readonly string[]>()
    }))
  })
}

export function getOrLoadCommitChain(
  state: PromotionRunState,
  baseCommitSha: string | null,
  tipSha: string
): Promise<GitCommitChainSnapshot> {
  return memoizeRunPromise(state.chainCache, `${baseCommitSha ?? 'NULL'}\0${tipSha}`, () =>
    readCommitChainChanges(
      state.context.repoIdentity.repoRoot,
      baseCommitSha,
      tipSha,
      state.maxCommitScan,
      state.context.gitOptions
    )
  )
}

export function getOrLoadIsCommitAncestor(
  state: PromotionRunState,
  ancestorSha: string,
  descendantSha: string
): Promise<boolean> {
  return memoizeRunPromise(state.ancestorCache, `${ancestorSha}\0${descendantSha}`, () =>
    isGitCommitAncestor(
      state.context.repoIdentity.repoRoot,
      ancestorSha,
      descendantSha,
      state.context.gitOptions
    )
  )
}

export function getOrLoadCommitMetadata(
  state: PromotionRunState,
  commitSha: string
): Promise<InlineChatCommitMetadata | null> {
  return memoizeRunPromise(state.commitMetadataCache, commitSha, () =>
    readCommitMetadata(state.context.repoIdentity.repoRoot, commitSha, state.context.gitOptions)
  )
}

export function getOrLoadIsCommitReachableFromLocalBranch(
  state: PromotionRunState,
  commitSha: string
): Promise<boolean> {
  return memoizeRunPromise(state.localBranchReachableCache, commitSha, () =>
    isCommitReachableFromLocalBranch(
      state.context.repoIdentity.repoRoot,
      commitSha,
      state.context.gitOptions
    )
  )
}

export function getOrLoadHasInProgressGitOperation(state: PromotionRunState): Promise<boolean> {
  if (!state.inProgressOperationPromise) {
    const { repoIdentity, gitOptions } = state.context
    const wslDistro = repoIdentity.wslDistro ?? gitOptions.wslDistro
    state.inProgressOperationPromise = hasInProgressWorktreeGitOperation(repoIdentity.repoRoot, {
      ...gitOptions,
      ...(wslDistro ? { wslDistro } : {})
    })
  }
  return state.inProgressOperationPromise
}

export function getOrLoadReflogShas(state: PromotionRunState): Promise<string[]> {
  if (!state.reflogShasPromise) {
    state.reflogShasPromise = readRecentHeadReflogShas(
      state.context.repoIdentity.repoRoot,
      state.maxReflogEntries,
      state.context.gitOptions
    )
  }
  return state.reflogShasPromise
}

export async function getOrLoadReflogFingerprint(state: PromotionRunState): Promise<string> {
  const shas = await getOrLoadReflogShas(state)
  return shas.join(',')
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
      prevTips.map(async (sha) => {
        const isHeadAncestor = await getOrLoadIsCommitAncestor(state, sha, state.headSha)
        if (isHeadAncestor) {
          return { sha, eligible: false }
        }
        const isBranchReachable = await getOrLoadIsCommitReachableFromLocalBranch(state, sha)
        return { sha, eligible: isBranchReachable }
      })
    )
    const reachableNonHead = checks.filter((entry) => entry.eligible).map((entry) => entry.sha)
    return pruneRedundantAncestorTips(state, reachableNonHead)
  })()
  state.reachableSiblingTipsByBaseCache.set(baseCommitSha, promise)
  return promise
}

function getOrLoadStagedDiffChanges(state: PromotionRunState): Promise<StagedDiffChangesResult> {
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
): Promise<{ targets: string[]; degraded: boolean }> {
  const { changes, degraded } = await getOrLoadStagedDiffChanges(state)
  if (!changes) {
    return { targets: [], degraded }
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
  return { targets, degraded }
}
