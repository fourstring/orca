import { isGitCommitAncestor } from './inline-chat-anchor-git-commands'
import type { InlineChatCommitAnchorWithCandidates } from './inline-chat-git-commit-candidates'
import {
  findLatestAddCommitForPath,
  readSingleCommitRenames,
  runPass1FollowHistory,
  type Pass1CommandResult,
  type RenameCommandContext
} from './inline-chat-git-rename-commands'
import type { Pass1RenameStep } from './inline-chat-git-rename-parsing'

export type RecreatedFileDeduplicationInput = {
  cmdCtx: RenameCommandContext
  targetCommitSha: string
  lookupPath: string
  knownPaths: ReadonlySet<string>
  commitAnchors: readonly InlineChatCommitAnchorWithCandidates[]
  pass1: Pass1CommandResult | null
  discoveredRenameSteps: readonly Pass1RenameStep[]
}

export type RecreatedFileDeduplicationResult = {
  excludedAnchorIds: Set<string>
  renameLimitExceeded: boolean
  renameLookupTimedOut: boolean
}

type AncestryPair = { ancestorSha: string; descendantSha: string }

type CutoffOutcome = {
  lookupCutoffSha: string | null
  lineageBirthSha: string | null
  renameLimitExceeded: boolean
  renameLookupTimedOut: boolean
}

function ancestryKey(ancestorSha: string, descendantSha: string): string {
  return `${ancestorSha}\0${descendantSha}`
}

async function resolveAncestryPairs(
  cmdCtx: RenameCommandContext,
  pairs: readonly AncestryPair[],
  memo: Map<string, boolean>
): Promise<void> {
  const uniquePending: AncestryPair[] = []
  const seen = new Set<string>()
  for (const pair of pairs) {
    const key = ancestryKey(pair.ancestorSha, pair.descendantSha)
    if (pair.ancestorSha === pair.descendantSha) {
      memo.set(key, true)
      continue
    }
    if (memo.has(key) || seen.has(key)) {
      continue
    }
    seen.add(key)
    uniquePending.push(pair)
  }
  if (uniquePending.length === 0) {
    return
  }
  const results = await Promise.all(
    uniquePending.map(async (pair) => ({
      key: ancestryKey(pair.ancestorSha, pair.descendantSha),
      isAncestor: await isGitCommitAncestor(
        cmdCtx.repoRoot,
        pair.ancestorSha,
        pair.descendantSha,
        cmdCtx.gitOptions
      )
    }))
  )
  for (const item of results) {
    memo.set(item.key, item.isAncestor)
  }
}

function buildRenamedAwayCommitMap(
  lookupPath: string,
  knownPaths: ReadonlySet<string>,
  renameSteps: readonly Pass1RenameStep[]
): Map<string, string> {
  const renamedAway = new Map<string, string>()
  for (const step of renameSteps) {
    if (
      step.commitSha !== null &&
      step.oldPath !== lookupPath &&
      knownPaths.has(step.oldPath) &&
      !renamedAway.has(step.oldPath)
    ) {
      renamedAway.set(step.oldPath, step.commitSha)
    }
  }
  return renamedAway
}

function extractTrustworthyBirthSha(pass1: Pass1CommandResult | null): string | null {
  if (
    pass1 === null ||
    pass1.timedOut ||
    pass1.renameLimitExceeded ||
    pass1.birth === null ||
    pass1.birth.isMerge ||
    pass1.birth.isRoot
  ) {
    return null
  }
  return pass1.birth.commitSha
}

async function resolveLookupPathCutoff(
  input: RecreatedFileDeduplicationInput,
  lookupCandidateShas: readonly string[],
  lineageBirthSha: string | null,
  ancestryMemo: Map<string, boolean>
): Promise<CutoffOutcome> {
  const { cmdCtx, targetCommitSha, lookupPath, pass1 } = input
  const noCutoff = (timedOut = false, limitExceeded = false): CutoffOutcome => ({
    lookupCutoffSha: null,
    lineageBirthSha,
    renameLimitExceeded: limitExceeded,
    renameLookupTimedOut: timedOut
  })
  if (lookupCandidateShas.length === 0) {
    return noCutoff()
  }
  if (lineageBirthSha !== null && pass1 !== null && pass1.renameSteps.length === 0) {
    return {
      lookupCutoffSha: lineageBirthSha,
      lineageBirthSha,
      renameLimitExceeded: false,
      renameLookupTimedOut: false
    }
  }
  if (
    pass1 !== null &&
    !pass1.timedOut &&
    !pass1.renameLimitExceeded &&
    pass1.renameSteps.length > 0
  ) {
    const firstStep = pass1.renameSteps[0]
    const lookupWasEarlierName = pass1.renameSteps.some((step) => step.oldPath === lookupPath)
    return {
      lookupCutoffSha:
        !lookupWasEarlierName && firstStep.newPath === lookupPath ? firstStep.commitSha : null,
      lineageBirthSha,
      renameLimitExceeded: false,
      renameLookupTimedOut: false
    }
  }

  const latestAdd = await findLatestAddCommitForPath(cmdCtx, targetCommitSha, lookupPath)
  if (latestAdd.timedOut || latestAdd.addCommit === null || latestAdd.addCommit.isRoot) {
    return noCutoff(latestAdd.timedOut)
  }
  const addSha = latestAdd.addCommit.commitSha
  const preAddPairs = lookupCandidateShas
    .filter((sha) => sha !== addSha)
    .map((sha) => ({ ancestorSha: sha, descendantSha: addSha }))
  await resolveAncestryPairs(cmdCtx, preAddPairs, ancestryMemo)
  if (
    !preAddPairs.some(
      (pair) => ancestryMemo.get(ancestryKey(pair.ancestorSha, pair.descendantSha)) === true
    )
  ) {
    return noCutoff()
  }

  const singleCommit = await readSingleCommitRenames(cmdCtx, addSha)
  if (singleCommit.timedOut) {
    return noCutoff(true, singleCommit.renameLimitExceeded)
  }
  if (!singleCommit.renames.some((rename) => rename.newPath === lookupPath)) {
    return {
      lookupCutoffSha: addSha,
      lineageBirthSha,
      renameLimitExceeded: singleCommit.renameLimitExceeded,
      renameLookupTimedOut: false
    }
  }

  // `addSha` renamed a file onto `lookupPath`: distinguish round-trip `a -> b -> a` from `c -> a`.
  const inspectedPass1 = pass1 ?? (await runPass1FollowHistory(cmdCtx, targetCommitSha, lookupPath))
  const renameLimitExceeded = singleCommit.renameLimitExceeded || inspectedPass1.renameLimitExceeded
  if (inspectedPass1.timedOut) {
    return noCutoff(true, renameLimitExceeded)
  }
  const updatedBirthSha = lineageBirthSha ?? extractTrustworthyBirthSha(inspectedPass1)
  const steps =
    inspectedPass1.renameSteps.length > 0 ? inspectedPass1.renameSteps : input.discoveredRenameSteps
  const isRoundTrip = steps.some((step) => step.oldPath === lookupPath)
  return {
    lookupCutoffSha: isRoundTrip ? null : addSha,
    lineageBirthSha: updatedBirthSha,
    renameLimitExceeded,
    renameLookupTimedOut: false
  }
}

/**
 * Compute anchor IDs excluded due to recreated filenames (`git mv a b` + recreate `a`,
 * `git rm a` + recreate `a`, `c -> a` replacement) or reverse renamed-away leakage onto `b`.
 */
export async function computeExcludedAnchorIdsForRenames(
  input: RecreatedFileDeduplicationInput
): Promise<RecreatedFileDeduplicationResult> {
  const matchingAnchors = input.commitAnchors.filter((entry) =>
    entry.candidates.some((candidate) => input.knownPaths.has(candidate.filePath))
  )
  const excludedAnchorIds = new Set<string>()
  if (matchingAnchors.length === 0) {
    return { excludedAnchorIds, renameLimitExceeded: false, renameLookupTimedOut: false }
  }

  const ancestryMemo = new Map<string, boolean>()
  const renamedAwayByPath = buildRenamedAwayCommitMap(
    input.lookupPath,
    input.knownPaths,
    input.discoveredRenameSteps
  )
  const lookupCandidateShas = new Set<string>()
  for (const entry of matchingAnchors) {
    for (const candidate of entry.candidates) {
      if (
        candidate.filePath === input.lookupPath &&
        candidate.commitSha !== input.targetCommitSha
      ) {
        lookupCandidateShas.add(candidate.commitSha)
      }
    }
  }

  const cutoff = await resolveLookupPathCutoff(
    input,
    [...lookupCandidateShas],
    extractTrustworthyBirthSha(input.pass1),
    ancestryMemo
  )

  const pairsToResolve: AncestryPair[] = []
  for (const entry of matchingAnchors) {
    for (const candidate of entry.candidates) {
      if (!input.knownPaths.has(candidate.filePath)) {
        continue
      }
      if (cutoff.lineageBirthSha !== null && candidate.commitSha !== cutoff.lineageBirthSha) {
        pairsToResolve.push({
          ancestorSha: candidate.commitSha,
          descendantSha: cutoff.lineageBirthSha
        })
      }
      if (
        candidate.filePath === input.lookupPath &&
        cutoff.lookupCutoffSha !== null &&
        candidate.commitSha !== cutoff.lookupCutoffSha
      ) {
        pairsToResolve.push({
          ancestorSha: candidate.commitSha,
          descendantSha: cutoff.lookupCutoffSha
        })
      }
      const renamedAwaySha = renamedAwayByPath.get(candidate.filePath)
      if (renamedAwaySha !== undefined) {
        pairsToResolve.push({ ancestorSha: renamedAwaySha, descendantSha: candidate.commitSha })
      }
    }
  }
  await resolveAncestryPairs(input.cmdCtx, pairsToResolve, ancestryMemo)

  const isStrictAncestor = (olderSha: string, newerSha: string): boolean =>
    olderSha !== newerSha && ancestryMemo.get(ancestryKey(olderSha, newerSha)) === true

  for (const entry of matchingAnchors) {
    const matchingCandidates = entry.candidates.filter((candidate) =>
      input.knownPaths.has(candidate.filePath)
    )
    const allExcluded = matchingCandidates.every((candidate) => {
      if (
        cutoff.lineageBirthSha !== null &&
        isStrictAncestor(candidate.commitSha, cutoff.lineageBirthSha)
      ) {
        return true
      }
      if (
        candidate.filePath === input.lookupPath &&
        cutoff.lookupCutoffSha !== null &&
        isStrictAncestor(candidate.commitSha, cutoff.lookupCutoffSha)
      ) {
        return true
      }
      const renamedAwaySha = renamedAwayByPath.get(candidate.filePath)
      return (
        renamedAwaySha !== undefined &&
        ancestryMemo.get(ancestryKey(renamedAwaySha, candidate.commitSha)) === true
      )
    })
    if (allExcluded) {
      excludedAnchorIds.add(entry.item.anchor.id)
    }
  }

  return {
    excludedAnchorIds,
    renameLimitExceeded: cutoff.renameLimitExceeded,
    renameLookupTimedOut: cutoff.renameLookupTimedOut
  }
}
