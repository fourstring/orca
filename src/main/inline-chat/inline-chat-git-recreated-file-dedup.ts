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
  hasExternalTrackingAnchor: boolean,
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

  const preAddPairs = lookupCandidateShas
    .filter((sha) => sha !== addCutoff.commitSha)
    .map((sha) => ({ ancestorSha: sha, descendantSha: addCutoff.commitSha }))
  if ((await resolveAncestryPairsBounded(cmdCtx, preAddPairs, ancestryMemo)).timedOut) {
    return result(null, true)
  }
  const hasPreAddCandidate = preAddPairs.some(
    (pair) => ancestryMemo.get(ancestryKey(pair.ancestorSha, pair.descendantSha)) === true
  )
  if (!hasPreAddCandidate && !hasExternalTrackingAnchor) {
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
  renamedAwayByPath: ReadonlyMap<string, string>
): AncestryPair[] {
  const pairs: AncestryPair[] = []
  for (const entry of matchingAnchors) {
    for (const candidate of entry.candidates) {
      pairs.push({ ancestorSha: candidate.commitSha, descendantSha: targetCommitSha })
      if (!knownPaths.has(candidate.filePath)) {
        continue
      }
      if (cutoff.lineageBirth !== null && candidate.commitSha !== cutoff.lineageBirth.commitSha) {
        pairs.push({
          ancestorSha: candidate.commitSha,
          descendantSha: cutoff.lineageBirth.commitSha
        })
      }
      if (
        candidate.filePath === lookupPath &&
        cutoff.lookupCutoff !== null &&
        candidate.commitSha !== cutoff.lookupCutoff.commitSha
      ) {
        pairs.push({
          ancestorSha: candidate.commitSha,
          descendantSha: cutoff.lookupCutoff.commitSha
        })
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

  const lookupCandidateShas = new Set<string>()
  let hasExternalTrackingAnchor = false
  for (const entry of matchingAnchors) {
    let matchesLookup = false
    for (const candidate of entry.candidates) {
      if (
        candidate.filePath === input.lookupPath &&
        candidate.commitSha !== input.targetCommitSha
      ) {
        lookupCandidateShas.add(candidate.commitSha)
        matchesLookup = true
      }
    }
    if (
      matchesLookup &&
      entry.candidates.some((c) => c.source === 'tracking' && !input.knownPaths.has(c.filePath))
    ) {
      hasExternalTrackingAnchor = true
    }
  }

  const cutoff = await resolveLookupPathCutoff(
    input,
    [...lookupCandidateShas],
    hasExternalTrackingAnchor,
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
    renamedAwayByPath
  )
  if ((await resolveAncestryPairsBounded(input.cmdCtx, pairs, ancestryMemo)).timedOut) {
    return { excludedAnchorIds, renameLimitExceeded, renameLookupTimedOut: true }
  }

  const isStrictAncestor = (olderSha: string, newerSha: string): boolean =>
    olderSha !== newerSha && ancestryMemo.get(ancestryKey(olderSha, newerSha)) === true
  const isAncestorOrEqual = (olderSha: string, newerSha: string): boolean =>
    olderSha === newerSha || ancestryMemo.get(ancestryKey(olderSha, newerSha)) === true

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
      filePath,
      extraInspectionCommitSha,
      proofMemo
    })
    renameLimitExceeded = renameLimitExceeded || proof.renameLimitExceeded
    renameLookupTimedOut = renameLookupTimedOut || proof.timedOut
    return proof.proven
  }

  const evaluateCandidate = async (candidate: InlineChatAnchorRefCandidate): Promise<boolean> => {
    const renamedAwaySha = renamedAwayByPath.get(candidate.filePath)
    if (renamedAwaySha !== undefined && isAncestorOrEqual(renamedAwaySha, candidate.commitSha)) {
      return true
    }
    if (
      candidate.filePath === input.lookupPath &&
      cutoff.lookupCutoff !== null &&
      isStrictAncestor(candidate.commitSha, cutoff.lookupCutoff.commitSha) &&
      (await proveCutoff(candidate.commitSha, cutoff.lookupCutoff, input.lookupPath))
    ) {
      return true
    }
    if (
      cutoff.lineageBirth !== null &&
      isStrictAncestor(candidate.commitSha, cutoff.lineageBirth.commitSha) &&
      (await proveCutoff(candidate.commitSha, cutoff.lineageBirth, candidate.filePath))
    ) {
      return true
    }
    return false
  }

  const anchorDecisions = await mapWithConcurrency(
    matchingAnchors,
    RENAME_HELPER_CONCURRENCY,
    async (entry) => {
      const matching = entry.candidates.filter((c) => input.knownPaths.has(c.filePath))
      const ancestorMatching = matching.filter((c) =>
        isAncestorOrEqual(c.commitSha, input.targetCommitSha)
      )
      if (ancestorMatching.length > 0) {
        const flags = await Promise.all(ancestorMatching.map(evaluateCandidate))
        return { anchorId: entry.item.anchor.id, exclude: flags.every(Boolean) }
      }
      const externalTrack = entry.candidates.find(
        (c) =>
          c.source === 'tracking' &&
          !input.knownPaths.has(c.filePath) &&
          isAncestorOrEqual(c.commitSha, input.targetCommitSha)
      )
      if (
        externalTrack !== undefined &&
        cutoff.lookupCutoff !== null &&
        matching.every((c) => c.filePath === input.lookupPath) &&
        (await proveCutoff(
          matching[0].commitSha,
          cutoff.lookupCutoff,
          input.lookupPath,
          externalTrack.commitSha
        ))
      ) {
        return { anchorId: entry.item.anchor.id, exclude: true }
      }
      const flags = await Promise.all(matching.map(evaluateCandidate))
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
