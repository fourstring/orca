import {
  isValidGitCommitSha,
  isValidInlineChatRelativePath
} from '../../shared/inline-chat/inline-chat-path-validation'
import {
  batchCheckGitObjects,
  buildGitBlobSpec,
  isGitCommitAncestor
} from './inline-chat-anchor-git-commands'
import type { InlineChatDiscoverRenamedPathsContext } from './inline-chat-anchor-resolver-hooks'
import {
  getExistingBlob,
  isExistingCommit,
  type InlineChatAnchorRefCandidate
} from './inline-chat-git-commit-candidates'
import type { Pass2CommitRenameEdge } from './inline-chat-git-rename-cache'
import {
  runPass2CommitPairRenames,
  runPass2RecentCommitRenames,
  type Pass1CommandResult,
  type RenameCommandContext
} from './inline-chat-git-rename-commands'
import type { Pass1RenameStep } from './inline-chat-git-rename-parsing'

type MissingPathCandidateItem = {
  candidate: InlineChatAnchorRefCandidate
  sortTimestamp: number
}

export type Pass2DiscoveryResult = {
  renameLimitExceeded: boolean
  renameLookupTimedOut: boolean
}

const PASS2_PAIR_DIFF_CONCURRENCY = 4

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length })
  let nextIndex = 0
  const runWorker = async (): Promise<void> => {
    const current = nextIndex
    if (current >= items.length) {
      return
    }
    nextIndex += 1
    results[current] = await worker(items[current])
    await runWorker()
  }
  const workerCount = Math.min(concurrency, items.length)
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
  return results
}

function collectExternalCandidates(
  context: InlineChatDiscoverRenamedPathsContext,
  knownPaths: ReadonlySet<string>
): MissingPathCandidateItem[] {
  const items: MissingPathCandidateItem[] = []
  for (const entry of context.commitAnchors) {
    const baseTimestamp = Math.max(
      entry.item.anchor.updatedAt,
      entry.item.anchor.originCommitTimestamp ?? 0
    )
    for (const candidate of entry.candidates) {
      if (
        !knownPaths.has(candidate.filePath) &&
        isValidGitCommitSha(candidate.commitSha) &&
        isValidInlineChatRelativePath(candidate.filePath)
      ) {
        items.push({ candidate, sortTimestamp: Math.max(baseTimestamp, candidate.updatedAt) })
      }
    }
  }
  return items
}

async function filterMissingTargetPathCandidates(
  cmdCtx: RenameCommandContext,
  targetCommitSha: string,
  externalItems: readonly MissingPathCandidateItem[]
): Promise<MissingPathCandidateItem[]> {
  const specs: string[] = [`${targetCommitSha}^{commit}`]
  for (const item of externalItems) {
    specs.push(
      `${item.candidate.commitSha}^{commit}`,
      buildGitBlobSpec(targetCommitSha, item.candidate.filePath)
    )
  }
  const batchMap = await batchCheckGitObjects(cmdCtx.repoRoot, specs, cmdCtx.gitOptions)
  if (!isExistingCommit(batchMap, targetCommitSha)) {
    return []
  }
  return externalItems.filter(
    (item) =>
      isExistingCommit(batchMap, item.candidate.commitSha) &&
      getExistingBlob(batchMap, buildGitBlobSpec(targetCommitSha, item.candidate.filePath)) === null
  )
}

async function filterEdgesAfterBirth(
  cmdCtx: RenameCommandContext,
  edges: readonly Pass2CommitRenameEdge[],
  nonMergeBirthSha: string | null
): Promise<readonly Pass2CommitRenameEdge[]> {
  if (nonMergeBirthSha === null || edges.length === 0) {
    return edges
  }
  const uniqueShas = new Set<string>()
  for (const edge of edges) {
    if (edge.commitSha !== null && edge.commitSha !== nonMergeBirthSha) {
      uniqueShas.add(edge.commitSha)
    }
  }
  const excludedCommits = new Set<string>()
  if (uniqueShas.size > 0) {
    const checks = await Promise.all(
      [...uniqueShas].map(async (sha) => ({
        sha,
        predatesBirth: await isGitCommitAncestor(
          cmdCtx.repoRoot,
          sha,
          nonMergeBirthSha,
          cmdCtx.gitOptions
        )
      }))
    )
    for (const check of checks) {
      if (check.predatesBirth) {
        excludedCommits.add(check.sha)
      }
    }
  }
  return edges.filter((edge) => edge.commitSha === null || !excludedCommits.has(edge.commitSha))
}

function walkReverseRenameEdges(
  edges: readonly Pass2CommitRenameEdge[],
  knownPaths: Set<string>,
  discoveredRenameSteps: Pass1RenameStep[]
): void {
  let progress = true
  while (progress) {
    progress = false
    for (const edge of edges) {
      if (knownPaths.has(edge.newPath) && !knownPaths.has(edge.oldPath)) {
        knownPaths.add(edge.oldPath)
        discoveredRenameSteps.push({
          commitSha: edge.commitSha,
          oldPath: edge.oldPath,
          newPath: edge.newPath
        })
        progress = true
      }
    }
  }
}

async function selectPass2RefCommits(
  cmdCtx: RenameCommandContext,
  targetCommitSha: string,
  remainingMissing: readonly MissingPathCandidateItem[],
  nonMergeBirthSha: string | null,
  maxRefCommits: number
): Promise<string[]> {
  const timestampByRefSha = new Map<string, number>()
  for (const item of remainingMissing) {
    const sha = item.candidate.commitSha
    if (sha === targetCommitSha) {
      continue
    }
    const existing = timestampByRefSha.get(sha)
    if (existing === undefined || item.sortTimestamp > existing) {
      timestampByRefSha.set(sha, item.sortTimestamp)
    }
  }
  const ordered = [...timestampByRefSha.entries()]
    .toSorted((left, right) => right[1] - left[1])
    .slice(0, maxRefCommits)
    .map(([sha]) => sha)
  if (nonMergeBirthSha === null || ordered.length === 0) {
    return ordered
  }
  const checks = await Promise.all(
    ordered.map(async (sha) => ({
      sha,
      predatesBirth:
        sha !== nonMergeBirthSha &&
        (await isGitCommitAncestor(cmdCtx.repoRoot, sha, nonMergeBirthSha, cmdCtx.gitOptions))
    }))
  )
  return checks.filter((check) => !check.predatesBirth).map((check) => check.sha)
}

/**
 * Pass 2 fallback: batch-check missing paths at `targetCommitSha`, walk recent non-first-parent
 * rename commits transitively, and diff up to `maxRefCommits` remaining ref commits against target.
 */
export async function discoverPass2RenamedPaths(params: {
  cmdCtx: RenameCommandContext
  context: InlineChatDiscoverRenamedPathsContext
  pass1Result: Pass1CommandResult | null
  knownPaths: Set<string>
  discoveredRenameSteps: Pass1RenameStep[]
  maxRefCommits: number
}): Promise<Pass2DiscoveryResult> {
  const { cmdCtx, context, pass1Result, knownPaths, discoveredRenameSteps } = params
  const externalItems = collectExternalCandidates(context, knownPaths)
  if (externalItems.length === 0) {
    return { renameLimitExceeded: false, renameLookupTimedOut: false }
  }

  const missingAtTarget = await filterMissingTargetPathCandidates(
    cmdCtx,
    context.targetCommitSha,
    externalItems
  )
  if (missingAtTarget.length === 0) {
    return { renameLimitExceeded: false, renameLookupTimedOut: false }
  }

  const nonMergeBirthSha =
    pass1Result !== null &&
    !pass1Result.renameLimitExceeded &&
    pass1Result.birth !== null &&
    !pass1Result.birth.isMerge &&
    !pass1Result.birth.isRoot
      ? pass1Result.birth.commitSha
      : null

  const recentLog = await runPass2RecentCommitRenames(cmdCtx, context.targetCommitSha)
  let renameLimitExceeded = recentLog.renameLimitExceeded
  let renameLookupTimedOut = recentLog.timedOut
  if (!recentLog.timedOut && recentLog.edges.length > 0) {
    const validEdges = await filterEdgesAfterBirth(cmdCtx, recentLog.edges, nonMergeBirthSha)
    walkReverseRenameEdges(validEdges, knownPaths, discoveredRenameSteps)
  }

  const stillMissing = missingAtTarget.filter((item) => !knownPaths.has(item.candidate.filePath))
  if (stillMissing.length === 0 || renameLookupTimedOut) {
    return { renameLimitExceeded, renameLookupTimedOut }
  }

  const refShas = await selectPass2RefCommits(
    cmdCtx,
    context.targetCommitSha,
    stillMissing,
    nonMergeBirthSha,
    params.maxRefCommits
  )
  const pairDiffs = await mapWithConcurrency(refShas, PASS2_PAIR_DIFF_CONCURRENCY, (refSha) =>
    runPass2CommitPairRenames(cmdCtx, refSha, context.targetCommitSha)
  )
  for (const pairDiff of pairDiffs) {
    renameLimitExceeded = renameLimitExceeded || pairDiff.renameLimitExceeded
    renameLookupTimedOut = renameLookupTimedOut || pairDiff.timedOut
    for (const rename of pairDiff.renames) {
      if (rename.newPath === context.lookupPath) {
        knownPaths.add(rename.oldPath)
      }
    }
  }

  return { renameLimitExceeded, renameLookupTimedOut }
}
