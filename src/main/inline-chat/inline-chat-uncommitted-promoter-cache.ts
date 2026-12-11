import type { InlineChatUncommittedSource } from '../../shared/inline-chat/inline-chat-types'
import type { InlineChatWindowHashCache } from './inline-chat-anchor-fingerprint'
import {
  buildGitBlobSpec,
  buildGitIndexBlobSpec,
  isGitCommitAncestor,
  readDiskFileText,
  readGitBlobText
} from './inline-chat-anchor-git-commands'
import type { InlineChatPromoteUncommittedContext } from './inline-chat-anchor-resolver-hooks'
import { extractLinesForFingerprintMatch } from './inline-chat-folder-anchor'
import {
  readCommitChainChanges,
  readRecentHeadReflogShas,
  readStagedRenameForPath
} from './inline-chat-uncommitted-git-history'
import type { GitCommitChainSnapshot } from './inline-chat-uncommitted-history-parser'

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
  stagedRenameCache: Map<string, Promise<string | null>>
  reflogShasPromise: Promise<string[]> | null
  reflogTipsByBaseCache: Map<string, Promise<string[]>>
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
    stagedRenameCache: new Map(),
    reflogShasPromise: null,
    reflogTipsByBaseCache: new Map()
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
  const promise = readGitBlobText(
    state.context.repoIdentity.repoRoot,
    buildGitBlobSpec(commitSha, filePath),
    state.context.gitOptions
  ).then((result) => ({
    lines: extractLinesForFingerprintMatch(result),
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
    const { repoRoot } = state.context.repoIdentity
    const ancestorFlags = await Promise.all(
      candidates.map((sha) =>
        isGitCommitAncestor(repoRoot, baseCommitSha, sha, state.context.gitOptions)
      )
    )
    return candidates.filter((_, index) => ancestorFlags[index])
  })()
  state.reflogTipsByBaseCache.set(baseCommitSha, promise)
  return promise
}

export function getOrLoadStagedRename(
  state: PromotionRunState,
  sourcePath: string
): Promise<string | null> {
  const existing = state.stagedRenameCache.get(sourcePath)
  if (existing) {
    return existing
  }
  const promise = readStagedRenameForPath(
    state.context.repoIdentity.repoRoot,
    state.headSha,
    sourcePath,
    state.context.gitOptions
  )
  state.stagedRenameCache.set(sourcePath, promise)
  return promise
}
