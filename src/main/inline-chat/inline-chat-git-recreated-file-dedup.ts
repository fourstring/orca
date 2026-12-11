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
  type AncestryPair,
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

type CutoffOutcome = {
  lookupCutoff: CutoffCommit | null
  lineageBirth: CutoffCommit | null
  renameLimitExceeded: boolean
  renameLookupTimedOut: boolean
}

async function resolveLookupPathCutoff(
  input: RecreatedFileDeduplicationInput,
  lookupCandidateShas: readonly string[],
  lineageBirth: CutoffCommit | null,
  ancestryMemo: Map<string, boolean>
): Promise<CutoffOutcome> {
  const { cmdCtx, targetCommitSha, lookupPath, pass1 } = input
  const result = (
    lookupCutoff: CutoffCommit | null,
    timedOut = false,
    limitExceeded = false,
    birth = lineageBirth
  ): CutoffOutcome => ({
    lookupCutoff,
    lineageBirth: birth,
    renameLimitExceeded: limitExceeded,
    renameLookupTimedOut: timedOut
  })
  if (lookupCandidateShas.length === 0) {
    return result(null)
  }

  const latestAdd = await findLatestAddCommitForPath(cmdCtx, targetCommitSha, lookupPath)
  if (latestAdd.timedOut || latestAdd.addCommit === null || latestAdd.addCommit.isRoot) {
    return result(null, latestAdd.timedOut)
  }
  const addCutoff: CutoffCommit = {
    commitSha: latestAdd.addCommit.commitSha,
    firstParentSha: latestAdd.addCommit.firstParentSha
  }

  const descendantPairs = lookupCandidateShas
    .filter((sha) => sha !== addCutoff.commitSha)
    .map((sha) => ({ ancestorSha: addCutoff.commitSha, descendantSha: sha }))
  if ((await resolveAncestryPairsBounded(cmdCtx, descendantPairs, ancestryMemo)).timedOut) {
    return result(null, true)
  }
  const hasNonDescendantCandidate = descendantPairs.some(
    (pair) => ancestryMemo.get(ancestryKey(pair.ancestorSha, pair.descendantSha)) === false
  )
  if (!hasNonDescendantCandidate) {
    return result(null)
  }

  const singleCommit = await readSingleCommitRenames(cmdCtx, addCutoff.commitSha)
  if (singleCommit.timedOut) {
    return result(null, true, singleCommit.renameLimitExceeded)
  }
  if (!singleCommit.renames.some((rename) => rename.newPath === lookupPath)) {
    return result(addCutoff, false, singleCommit.renameLimitExceeded)
  }

  // Distinguish round-trip `a -> b -> a` from replacement `c -> a`.
  const inspectedPass1 = pass1 ?? (await runPass1FollowHistory(cmdCtx, targetCommitSha, lookupPath))
  const renameLimitExceeded = singleCommit.renameLimitExceeded || inspectedPass1.renameLimitExceeded
  if (inspectedPass1.timedOut) {
    return result(null, true, renameLimitExceeded)
  }
  const steps =
    inspectedPass1.renameSteps.length > 0 ? inspectedPass1.renameSteps : input.discoveredRenameSteps
  const isRoundTrip = steps.some((step) => step.oldPath === lookupPath)
  return result(
    isRoundTrip ? null : addCutoff,
    false,
    renameLimitExceeded,
    lineageBirth ?? extractNonMergeBirth(inspectedPass1)
  )
}

function collectCandidateAncestryPairs(
  matchingAnchors: readonly InlineChatCommitAnchorWithCandidates[],
  targetCommitSha: string,
  lookupPath: string,
  knownPaths: ReadonlySet<string>,
  cutoff: CutoffOutcome,
  renamedAwayByPath: ReadonlyMap<string, string>,
  renamedIntoByPath: ReadonlyMap<string, CutoffCommit>
): AncestryPair[] {
  const pairs: AncestryPair[] = []
  const pushCutoffPair = (targetCutoff: CutoffCommit | null, candidateSha: string): void => {
    if (
      targetCutoff !== null &&
      candidateSha !== targetCutoff.commitSha &&
      candidateSha !== targetCommitSha
    ) {
      pairs.push({ ancestorSha: targetCutoff.commitSha, descendantSha: candidateSha })
    }
  }
  for (const entry of matchingAnchors) {
    for (const candidate of entry.candidates) {
      pairs.push({ ancestorSha: candidate.commitSha, descendantSha: targetCommitSha })
      if (!knownPaths.has(candidate.filePath)) {
        continue
      }
      pushCutoffPair(cutoff.lineageBirth, candidate.commitSha)
      pushCutoffPair(renamedIntoByPath.get(candidate.filePath) ?? null, candidate.commitSha)
      if (candidate.filePath === lookupPath) {
        pushCutoffPair(cutoff.lookupCutoff, candidate.commitSha)
      }
      const renamedAwaySha = renamedAwayByPath.get(candidate.filePath)
      if (renamedAwaySha !== undefined) {
        pairs.push({ ancestorSha: renamedAwaySha, descendantSha: candidate.commitSha })
      }
    }
  }
  return pairs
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
    extractNonMergeBirth(input.pass1),
    ancestryMemo
  )
  let renameLimitExceeded = cutoff.renameLimitExceeded
  let renameLookupTimedOut = cutoff.renameLookupTimedOut
  if (renameLookupTimedOut) {
    return { excludedAnchorIds, renameLimitExceeded, renameLookupTimedOut }
  }

  const pairs = collectCandidateAncestryPairs(
    matchingAnchors,
    input.targetCommitSha,
    input.lookupPath,
    input.knownPaths,
    cutoff,
    renamedAwayByPath,
    renamedIntoByPath
  )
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
    const renamedAwaySha = renamedAwayByPath.get(candidate.filePath)
    if (renamedAwaySha !== undefined && isAncestorOrEqual(renamedAwaySha, candidate.commitSha)) {
      return true
    }
    if (!allowNonDescendantCutoff || candidate.commitSha === input.targetCommitSha) {
      return false
    }
    const { commitSha, filePath } = candidate
    return (
      (filePath === input.lookupPath &&
        (await matchesCutoff(commitSha, cutoff.lookupCutoff, filePath, extraSha))) ||
      (await matchesCutoff(commitSha, cutoff.lineageBirth, filePath, extraSha)) ||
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
