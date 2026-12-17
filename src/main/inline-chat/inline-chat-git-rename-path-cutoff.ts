import { ancestryKey, resolveAncestryPairsBounded } from './inline-chat-git-rename-concurrency'
import {
  readSingleCommitRenames,
  runPass2CommitPairRenames,
  runPass1FollowHistory,
  type Pass1CommandResult,
  type RenameCommandContext
} from './inline-chat-git-rename-commands'
import { extractNonMergeBirth, type CutoffCommit } from './inline-chat-git-rename-dag'
import type { Pass1RenameStep } from './inline-chat-git-rename-parsing'
import {
  findLatestAddCommitForPath,
  findLatestDeleteCommitBounded,
  findLatestDeleteCommitInRange
} from './inline-chat-git-rename-path-history'

export type PathAddCutoffResult = {
  path: string
  cutoff: CutoffCommit | null
  discoveredBirth: CutoffCommit | null
  renameLimitExceeded: boolean
  renameLookupTimedOut: boolean
}

function resolvePreRoundTripCutoff(
  inspectedPass1: Pass1CommandResult,
  path: string
): CutoffCommit | null {
  if (inspectedPass1.timedOut || inspectedPass1.renameLimitExceeded) {
    return null
  }
  const steps = inspectedPass1.renameSteps
  let lastRoundTripExitIndex = -1
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    if (steps[index].oldPath === path) {
      lastRoundTripExitIndex = index
      break
    }
  }
  if (lastRoundTripExitIndex === -1) {
    return null
  }
  if (inspectedPass1.birth !== null && inspectedPass1.birth.path === path) {
    return extractNonMergeBirth(inspectedPass1)
  }
  let oldestPreLoopRenameInto: Pass1RenameStep | null = null
  for (let index = lastRoundTripExitIndex + 1; index < steps.length; index += 1) {
    const step = steps[index]
    if (step.commitSha !== null && !step.isMerge && step.newPath === path) {
      oldestPreLoopRenameInto = step
    }
  }
  if (oldestPreLoopRenameInto === null || oldestPreLoopRenameInto.commitSha === null) {
    return null
  }
  return {
    commitSha: oldestPreLoopRenameInto.commitSha,
    firstParentSha: oldestPreLoopRenameInto.edgeParentSha ?? null,
    renameInSourcePath: oldestPreLoopRenameInto.oldPath
  }
}

/**
 * Resolve the latest non-merge add/rename-in cutoff for `path` at or before `upperSha`, stepping
 * past round-trip loops (`a -> tmp -> a`) to the pre-loop birth or replacement rename-in commit.
 */
export async function resolvePathAddCutoff(params: {
  cmdCtx: RenameCommandContext
  targetCommitSha: string
  lookupPath: string
  pass1: Pass1CommandResult | null
  path: string
  upperSha: string
  candidateShas: readonly string[]
  ancestryMemo: Map<string, boolean>
}): Promise<PathAddCutoffResult> {
  const {
    cmdCtx,
    targetCommitSha,
    lookupPath,
    pass1,
    path,
    upperSha,
    candidateShas,
    ancestryMemo
  } = params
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
  const cutoff: CutoffCommit | null = isRoundTrip
    ? resolvePreRoundTripCutoff(inspectedPass1, path)
    : { ...addCutoff, renameInSourcePath: renameIntoPath.oldPath }
  return done(
    cutoff,
    false,
    renameLimitExceeded,
    path === lookupPath ? extractNonMergeBirth(inspectedPass1) : null
  )
}

export type RenameAwayProofOutcome = {
  proven: boolean
  renameLimitExceeded: boolean
  timedOut: boolean
}

/**
 * Prove that `filePath` was actually renamed away (`R: filePath -> otherPath`) before `addCommitSha`
 * so pure `git rm` + `git revert` or delete + rewrite without `git mv` preserves anchors.
 */
export async function provePathRenamedAwayBeforeAdd(params: {
  cmdCtx: RenameCommandContext
  refSha: string
  addCommitSha: string
  addFirstParentSha: string | null
  targetCommitSha: string
  lookupPath: string
  knownPaths: ReadonlySet<string>
  filePath: string
  excludeRenameTargetPath?: string | null
  extraInspectionCommitSha?: string | null
  proofMemo: Map<string, RenameAwayProofOutcome>
}): Promise<RenameAwayProofOutcome> {
  const {
    cmdCtx,
    refSha,
    addCommitSha,
    addFirstParentSha,
    targetCommitSha,
    lookupPath,
    knownPaths,
    filePath
  } = params
  const memoKey = `${refSha}\0${addCommitSha}\0${lookupPath}\0${filePath}\0${params.excludeRenameTargetPath ?? ''}\0${params.extraInspectionCommitSha ?? ''}`
  const cached = params.proofMemo.get(memoKey)
  if (cached) {
    return cached
  }

  let renameLimitExceeded = false
  const finish = (outcome: RenameAwayProofOutcome): RenameAwayProofOutcome => {
    if (!outcome.timedOut) {
      params.proofMemo.set(memoKey, outcome)
    }
    return outcome
  }
  const hasRenameAway = (renames: readonly { oldPath: string; newPath: string }[]): boolean =>
    renames.some(
      (r) =>
        r.oldPath === filePath &&
        r.newPath !== filePath &&
        r.newPath !== lookupPath &&
        r.newPath !== params.excludeRenameTargetPath &&
        !knownPaths.has(r.newPath)
    )

  const targetDiff = await runPass2CommitPairRenames(cmdCtx, refSha, targetCommitSha)
  renameLimitExceeded = renameLimitExceeded || targetDiff.renameLimitExceeded
  if (targetDiff.timedOut) {
    return finish({ proven: false, renameLimitExceeded, timedOut: true })
  }
  if (hasRenameAway(targetDiff.renames)) {
    return finish({ proven: true, renameLimitExceeded, timedOut: false })
  }

  if (addFirstParentSha !== null && addFirstParentSha !== refSha) {
    const preAddDiff = await runPass2CommitPairRenames(cmdCtx, refSha, addFirstParentSha)
    renameLimitExceeded = renameLimitExceeded || preAddDiff.renameLimitExceeded
    if (preAddDiff.timedOut) {
      return finish({ proven: false, renameLimitExceeded, timedOut: true })
    }
    if (hasRenameAway(preAddDiff.renames)) {
      return finish({ proven: true, renameLimitExceeded, timedOut: false })
    }

    const deleteResult = await findLatestDeleteCommitInRange(
      cmdCtx,
      refSha,
      addFirstParentSha,
      filePath
    )
    if (deleteResult.timedOut) {
      return finish({ proven: false, renameLimitExceeded, timedOut: true })
    }
    let deleteCommit = deleteResult.deleteCommit
    if (deleteCommit === null && deleteResult.missing && params.extraInspectionCommitSha) {
      const fallbackDelete = await findLatestDeleteCommitBounded(
        cmdCtx,
        addFirstParentSha,
        filePath
      )
      if (fallbackDelete.timedOut) {
        return finish({ proven: false, renameLimitExceeded, timedOut: true })
      }
      deleteCommit = fallbackDelete.deleteCommit
    }
    if (deleteCommit !== null) {
      const delRenames = await readSingleCommitRenames(cmdCtx, deleteCommit.commitSha)
      renameLimitExceeded = renameLimitExceeded || delRenames.renameLimitExceeded
      if (delRenames.timedOut) {
        return finish({ proven: false, renameLimitExceeded, timedOut: true })
      }
      if (hasRenameAway(delRenames.renames)) {
        return finish({ proven: true, renameLimitExceeded, timedOut: false })
      }
    }
  }

  if (params.extraInspectionCommitSha) {
    const extraRenames = await readSingleCommitRenames(cmdCtx, params.extraInspectionCommitSha)
    renameLimitExceeded = renameLimitExceeded || extraRenames.renameLimitExceeded
    if (extraRenames.timedOut) {
      return finish({ proven: false, renameLimitExceeded, timedOut: true })
    }
    if (hasRenameAway(extraRenames.renames)) {
      return finish({ proven: true, renameLimitExceeded, timedOut: false })
    }
  }

  return finish({ proven: false, renameLimitExceeded, timedOut: false })
}
