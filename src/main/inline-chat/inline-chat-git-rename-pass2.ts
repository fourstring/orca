import {
  isValidGitCommitSha,
  isValidInlineChatRelativePath
} from '../../shared/inline-chat/inline-chat-path-validation'
import { buildGitBlobSpec } from './inline-chat-anchor-git-commands'
import type { InlineChatDiscoverRenamedPathsContext } from './inline-chat-anchor-resolver-hooks'
import {
  getExistingBlob,
  isExistingCommit,
  type InlineChatAnchorRefCandidate
} from './inline-chat-git-commit-candidates'
import {
  runPass2CommitPairRenames,
  runPass2CommitWindowRenames,
  type Pass1CommandResult,
  type RenameCommandContext
} from './inline-chat-git-rename-commands'
import { mapWithConcurrency, RENAME_HELPER_CONCURRENCY } from './inline-chat-git-rename-concurrency'
import { walkCommitWindowRenames } from './inline-chat-git-rename-dag'
import { runSafeBatchCheck, runSafeIsCommitAncestor } from './inline-chat-git-rename-exec'
import type { Pass1RenameStep } from './inline-chat-git-rename-parsing'

type ExternalCandidateItem = {
  candidate: InlineChatAnchorRefCandidate
  sortTimestamp: number
}

export type Pass2DiscoveryResult = {
  renameLimitExceeded: boolean
  renameLookupTimedOut: boolean
}

function collectExternalCandidates(
  context: InlineChatDiscoverRenamedPathsContext,
  knownPaths: ReadonlySet<string>
): ExternalCandidateItem[] {
  const items: ExternalCandidateItem[] = []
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

async function classifyExternalCandidates(
  cmdCtx: RenameCommandContext,
  targetCommitSha: string,
  externalItems: readonly ExternalCandidateItem[]
): Promise<{
  timedOut: boolean
  existingCommitItems: ExternalCandidateItem[]
  missingTargetPathItems: ExternalCandidateItem[]
}> {
  const specs: string[] = [`${targetCommitSha}^{commit}`]
  for (const item of externalItems) {
    specs.push(
      `${item.candidate.commitSha}^{commit}`,
      buildGitBlobSpec(targetCommitSha, item.candidate.filePath)
    )
  }
  const checked = await runSafeBatchCheck(cmdCtx, specs)
  if (checked.timedOut || checked.batchMap === null) {
    return { timedOut: checked.timedOut, existingCommitItems: [], missingTargetPathItems: [] }
  }
  const { batchMap } = checked
  if (!isExistingCommit(batchMap, targetCommitSha)) {
    return { timedOut: false, existingCommitItems: [], missingTargetPathItems: [] }
  }
  const existingCommitItems: ExternalCandidateItem[] = []
  const missingTargetPathItems: ExternalCandidateItem[] = []
  for (const item of externalItems) {
    if (!isExistingCommit(batchMap, item.candidate.commitSha)) {
      continue
    }
    existingCommitItems.push(item)
    if (
      getExistingBlob(batchMap, buildGitBlobSpec(targetCommitSha, item.candidate.filePath)) === null
    ) {
      missingTargetPathItems.push(item)
    }
  }
  return { timedOut: false, existingCommitItems, missingTargetPathItems }
}

async function selectPass2RefCommits(
  cmdCtx: RenameCommandContext,
  targetCommitSha: string,
  remainingMissing: readonly ExternalCandidateItem[],
  nonMergeBirthSha: string | null,
  maxRefCommits: number
): Promise<{ refShas: string[]; timedOut: boolean }> {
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
    return { refShas: ordered, timedOut: false }
  }
  let timedOut = false
  const checks = await mapWithConcurrency(ordered, RENAME_HELPER_CONCURRENCY, async (sha) => {
    if (sha === nonMergeBirthSha) {
      return { sha, predatesBirth: false }
    }
    const check = await runSafeIsCommitAncestor(cmdCtx, sha, nonMergeBirthSha)
    if (check.timedOut) {
      timedOut = true
    }
    return { sha, predatesBirth: check.isAncestor }
  })
  return {
    refShas: checks.filter((check) => !check.predatesBirth).map((check) => check.sha),
    timedOut
  }
}

/**
 * Pass 2 fallback under a shared deadline: batch-check external candidates, walk bounded
 * newest-first commit windows (including merged PR branches when Pass 1 stopped at a merge),
 * and diff up to `maxRefCommits` remaining missing-path commits against `targetCommitSha`.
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

  const classified = await classifyExternalCandidates(
    cmdCtx,
    context.targetCommitSha,
    externalItems
  )
  if (classified.timedOut) {
    return { renameLimitExceeded: false, renameLookupTimedOut: true }
  }

  const mergeBirth =
    pass1Result !== null &&
    !pass1Result.timedOut &&
    pass1Result.birth !== null &&
    pass1Result.birth.isMerge
      ? pass1Result.birth
      : null
  const shouldWalkRecentWindow =
    classified.missingTargetPathItems.length > 0 ||
    (mergeBirth !== null && classified.existingCommitItems.length > 0)
  if (!shouldWalkRecentWindow) {
    return { renameLimitExceeded: false, renameLookupTimedOut: false }
  }

  const stopAtBirth =
    pass1Result !== null &&
    !pass1Result.renameLimitExceeded &&
    pass1Result.birth !== null &&
    !pass1Result.birth.isMerge &&
    !pass1Result.birth.isRoot
      ? { commitSha: pass1Result.birth.commitSha, path: pass1Result.birth.path }
      : null

  let renameLimitExceeded = false
  let renameLookupTimedOut = false

  const recentWindow = await runPass2CommitWindowRenames(
    cmdCtx,
    [context.targetCommitSha],
    `recent:${context.targetCommitSha}`
  )
  renameLimitExceeded = renameLimitExceeded || recentWindow.renameLimitExceeded
  renameLookupTimedOut = renameLookupTimedOut || recentWindow.timedOut
  if (!recentWindow.timedOut && recentWindow.nodes.length > 0) {
    walkCommitWindowRenames({
      nodes: recentWindow.nodes,
      seedCommits: [context.targetCommitSha],
      seedPaths: new Set([context.lookupPath]),
      stopAtBirth,
      knownPaths,
      discoveredRenameSteps
    })
  }

  // If Pass 1 stopped at a merge commit outside the recent-20 window, walk the merged PR branch boundedly.
  if (
    !renameLookupTimedOut &&
    mergeBirth !== null &&
    mergeBirth.parentShas.length >= 2 &&
    classified.existingCommitItems.some((item) => !knownPaths.has(item.candidate.filePath))
  ) {
    const firstParent = mergeBirth.parentShas[0]
    const sideParents = mergeBirth.parentShas.slice(1)
    const mergeWindow = await runPass2CommitWindowRenames(
      cmdCtx,
      [...sideParents, '--not', firstParent],
      `merge:${mergeBirth.commitSha}`
    )
    renameLimitExceeded = renameLimitExceeded || mergeWindow.renameLimitExceeded
    renameLookupTimedOut = renameLookupTimedOut || mergeWindow.timedOut
    if (!mergeWindow.timedOut && mergeWindow.nodes.length > 0) {
      walkCommitWindowRenames({
        nodes: mergeWindow.nodes,
        seedCommits: sideParents,
        seedPaths: new Set([mergeBirth.path]),
        stopAtBirth: null,
        knownPaths,
        discoveredRenameSteps
      })
    }
  }

  const stillMissing = classified.missingTargetPathItems.filter(
    (item) => !knownPaths.has(item.candidate.filePath)
  )
  if (stillMissing.length === 0 || renameLookupTimedOut) {
    return { renameLimitExceeded, renameLookupTimedOut }
  }

  const selected = await selectPass2RefCommits(
    cmdCtx,
    context.targetCommitSha,
    stillMissing,
    stopAtBirth?.commitSha ?? null,
    params.maxRefCommits
  )
  renameLookupTimedOut = renameLookupTimedOut || selected.timedOut
  if (selected.refShas.length === 0 || renameLookupTimedOut) {
    return { renameLimitExceeded, renameLookupTimedOut }
  }

  const pairDiffs = await mapWithConcurrency(
    selected.refShas,
    RENAME_HELPER_CONCURRENCY,
    (refSha) => runPass2CommitPairRenames(cmdCtx, refSha, context.targetCommitSha)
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
