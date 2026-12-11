import type {
  InlineChatAnchorRefCandidate,
  InlineChatCommitAnchorWithCandidates
} from './inline-chat-git-commit-candidates'
import {
  readSingleCommitRenames,
  runPass1FollowHistory,
  type Pass1CommandResult,
  type RenameCommandContext
} from './inline-chat-git-rename-commands'
import {
  buildRenamedAwayCommitMap,
  buildRenamedIntoCommitMap,
  collectCandidateAncestryPairs,
  extractNonMergeBirth,
  type CutoffCommit
} from './inline-chat-git-rename-dag'
import { mapWithConcurrency, RENAME_HELPER_CONCURRENCY } from './inline-chat-git-rename-exec'
import type { Pass1RenameStep } from './inline-chat-git-rename-parsing'
import {
  ancestryKey,
  findLatestAddCommitForPath,
  provePathRenamedAwayBeforeAdd,
  resolveAncestryPairsBounded,
  type RenameAwayProofOutcome
} from './inline-chat-git-rename-proof'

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

type PathAddCutoffResult = {
  path: string
  cutoff: CutoffCommit | null
  discoveredBirth: CutoffCommit | null
  renameLimitExceeded: boolean
  renameLookupTimedOut: boolean
}

async function resolvePathAddCutoff(params: {
  input: RecreatedFileDeduplicationInput
  path: string
  upperSha: string
  candidateShas: readonly string[]
  ancestryMemo: Map<string, boolean>
}): Promise<PathAddCutoffResult> {
  const { input, path, upperSha, candidateShas, ancestryMemo } = params
  const { cmdCtx, targetCommitSha, lookupPath, pass1 } = input
  const done = (
    cutoff: CutoffCommit | null,
    timedOut = false,
    limitExceeded = false,
    discoveredBirth: CutoffCommit | null = null
  ): PathAddCutoffResult => ({
    path,
    cutoff,
    discoveredBirth,
    renameLimitExceeded: limitExceeded,
    renameLookupTimedOut: timedOut
  })
  if (candidateShas.length === 0) {
    return done(null)
  }

  const latestAdd = await findLatestAddCommitForPath(cmdCtx, upperSha, path)
  if (latestAdd.timedOut || latestAdd.addCommit === null || latestAdd.addCommit.isRoot) {
    return done(null, latestAdd.timedOut)
  }
  const addCutoff: CutoffCommit = {
    commitSha: latestAdd.addCommit.commitSha,
    firstParentSha: latestAdd.addCommit.firstParentSha
  }

  const descendantPairs = candidateShas
    .filter((sha) => sha !== addCutoff.commitSha)
    .map((sha) => ({ ancestorSha: addCutoff.commitSha, descendantSha: sha }))
  if ((await resolveAncestryPairsBounded(cmdCtx, descendantPairs, ancestryMemo)).timedOut) {
    return done(null, true)
  }
  const hasNonDescendantCandidate = descendantPairs.some(
    (pair) => ancestryMemo.get(ancestryKey(pair.ancestorSha, pair.descendantSha)) === false
  )
  if (!hasNonDescendantCandidate) {
    return done(null)
  }

  const singleCommit = await readSingleCommitRenames(cmdCtx, addCutoff.commitSha)
  if (singleCommit.timedOut) {
    return done(null, true, singleCommit.renameLimitExceeded)
  }
  const renameIntoPath = singleCommit.renames.find((rename) => rename.newPath === path)
  if (!renameIntoPath) {
    return done(addCutoff, false, singleCommit.renameLimitExceeded)
  }

  // Follow from `addCutoff.commitSha` (not `targetCommitSha`) so PR-branch round-trips `a -> tmp -> a` are detected.
  const inspectedPass1 =
    path === lookupPath && addCutoff.commitSha === targetCommitSha && pass1 !== null
      ? pass1
      : await runPass1FollowHistory(cmdCtx, addCutoff.commitSha, path)
  const renameLimitExceeded = singleCommit.renameLimitExceeded || inspectedPass1.renameLimitExceeded
  if (inspectedPass1.timedOut) {
    return done(null, true, renameLimitExceeded)
  }
  const isRoundTrip = inspectedPass1.renameSteps.some((step) => step.oldPath === path)
  return done(
    isRoundTrip ? null : { ...addCutoff, renameInSourcePath: renameIntoPath.oldPath },
    false,
    renameLimitExceeded,
    path === lookupPath ? extractNonMergeBirth(inspectedPass1) : null
  )
}

/**
 * Compute anchor IDs excluded due to recreated filenames (requiring verified `R: a -> b` rename-away
 * proof per Spec v7 §4.4), reverse renamed-away leakage onto `b`, and squash-merged tracking rows.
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
  const proofMemo = new Map<string, RenameAwayProofOutcome>()
  const renamedAwayByPath = buildRenamedAwayCommitMap(
    input.lookupPath,
    input.knownPaths,
    input.discoveredRenameSteps
  )
  const renamedIntoByPath = buildRenamedIntoCommitMap(
    input.lookupPath,
    input.knownPaths,
    input.discoveredRenameSteps
  )

  const candidateShasByPath = new Map<string, Set<string>>()
  for (const entry of matchingAnchors) {
    for (const candidate of entry.candidates) {
      if (
        !input.knownPaths.has(candidate.filePath) ||
        candidate.commitSha === input.targetCommitSha
      ) {
        continue
      }
      let set = candidateShasByPath.get(candidate.filePath)
      if (!set) {
        set = new Set<string>()
        candidateShasByPath.set(candidate.filePath, set)
      }
      set.add(candidate.commitSha)
    }
  }

  const pathQueries: { path: string; upperSha: string; candidateShas: string[] }[] = []
  for (const [path, shas] of candidateShasByPath) {
    const upperSha =
      path === input.lookupPath
        ? input.targetCommitSha
        : (renamedAwayByPath.get(path)?.firstParentSha ?? null)
    if (upperSha !== null) {
      pathQueries.push({ path, upperSha, candidateShas: [...shas] })
    }
  }

  const pathCutoffResults = await mapWithConcurrency(
    pathQueries,
    RENAME_HELPER_CONCURRENCY,
    (query) => resolvePathAddCutoff({ input, ...query, ancestryMemo })
  )
  const pathAddCutoffs = new Map<string, CutoffCommit>()
  let lineageBirth = extractNonMergeBirth(input.pass1)
  let renameLimitExceeded = false
  let renameLookupTimedOut = false
  for (const outcome of pathCutoffResults) {
    renameLimitExceeded = renameLimitExceeded || outcome.renameLimitExceeded
    renameLookupTimedOut = renameLookupTimedOut || outcome.renameLookupTimedOut
    if (outcome.cutoff !== null) {
      pathAddCutoffs.set(outcome.path, outcome.cutoff)
    }
    if (lineageBirth === null && outcome.discoveredBirth !== null) {
      lineageBirth = outcome.discoveredBirth
    }
  }
  if (renameLookupTimedOut) {
    return { excludedAnchorIds, renameLimitExceeded, renameLookupTimedOut }
  }

  const pairs = collectCandidateAncestryPairs({
    matchingAnchors,
    targetCommitSha: input.targetCommitSha,
    knownPaths: input.knownPaths,
    pathAddCutoffs,
    lineageBirth,
    renamedAwayByPath,
    renamedIntoByPath
  })
  if ((await resolveAncestryPairsBounded(input.cmdCtx, pairs, ancestryMemo)).timedOut) {
    return { excludedAnchorIds, renameLimitExceeded, renameLookupTimedOut: true }
  }

  const isAncestorOrEqual = (olderSha: string, newerSha: string): boolean =>
    olderSha === newerSha || ancestryMemo.get(ancestryKey(olderSha, newerSha)) === true
  const isConfirmedNonDescendant = (cutoffSha: string, candidateSha: string): boolean =>
    cutoffSha !== candidateSha && ancestryMemo.get(ancestryKey(cutoffSha, candidateSha)) === false

  const proveCutoff = async (
    refSha: string,
    targetCutoff: CutoffCommit,
    filePath: string,
    extraInspectionCommitSha?: string
  ): Promise<boolean> => {
    const proof = await provePathRenamedAwayBeforeAdd({
      cmdCtx: input.cmdCtx,
      refSha,
      addCommitSha: targetCutoff.commitSha,
      addFirstParentSha: targetCutoff.firstParentSha,
      targetCommitSha: input.targetCommitSha,
      lookupPath: input.lookupPath,
      knownPaths: input.knownPaths,
      filePath,
      excludeRenameTargetPath: targetCutoff.renameInSourcePath,
      extraInspectionCommitSha,
      proofMemo
    })
    renameLimitExceeded = renameLimitExceeded || proof.renameLimitExceeded
    renameLookupTimedOut = renameLookupTimedOut || proof.timedOut
    return proof.proven
  }

  const matchesCutoff = (
    candidateSha: string,
    targetCutoff: CutoffCommit | null,
    filePath: string,
    extraSha?: string
  ): Promise<boolean> =>
    targetCutoff !== null && isConfirmedNonDescendant(targetCutoff.commitSha, candidateSha)
      ? proveCutoff(candidateSha, targetCutoff, filePath, extraSha)
      : Promise.resolve(false)

  const evaluateCandidate = async (
    candidate: InlineChatAnchorRefCandidate,
    allowNonDescendantCutoff: boolean,
    extraSha?: string
  ): Promise<boolean> => {
    const renamedAway = renamedAwayByPath.get(candidate.filePath)
    if (
      renamedAway !== undefined &&
      isAncestorOrEqual(renamedAway.commitSha, candidate.commitSha)
    ) {
      return true
    }
    if (!allowNonDescendantCutoff || candidate.commitSha === input.targetCommitSha) {
      return false
    }
    const { commitSha, filePath } = candidate
    return (
      (await matchesCutoff(commitSha, pathAddCutoffs.get(filePath) ?? null, filePath, extraSha)) ||
      (await matchesCutoff(commitSha, lineageBirth, filePath, extraSha)) ||
      matchesCutoff(commitSha, renamedIntoByPath.get(filePath) ?? null, filePath, extraSha)
    )
  }

  const anchorDecisions = await mapWithConcurrency(
    matchingAnchors,
    RENAME_HELPER_CONCURRENCY,
    async (entry) => {
      const matching = entry.candidates.filter((c) => input.knownPaths.has(c.filePath))
      const ancestorMatching = matching.filter((c) =>
        isAncestorOrEqual(c.commitSha, input.targetCommitSha)
      )
      const candidates = ancestorMatching.length > 0 ? ancestorMatching : matching
      const externalTrack =
        ancestorMatching.length === 0
          ? entry.candidates.find(
              (c) =>
                c.source === 'tracking' &&
                !input.knownPaths.has(c.filePath) &&
                isAncestorOrEqual(c.commitSha, input.targetCommitSha)
            )
          : undefined
      const allowCutoff = ancestorMatching.length > 0 || externalTrack !== undefined
      const flags = await Promise.all(
        candidates.map((c) => evaluateCandidate(c, allowCutoff, externalTrack?.commitSha))
      )
      return { anchorId: entry.item.anchor.id, exclude: flags.every(Boolean) }
    }
  )

  for (const decision of anchorDecisions) {
    if (decision.exclude) {
      excludedAnchorIds.add(decision.anchorId)
    }
  }
  return { excludedAnchorIds, renameLimitExceeded, renameLookupTimedOut }
}
