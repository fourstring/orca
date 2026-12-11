import {
  readSingleCommitRenames,
  runPass2CommitPairRenames,
  type RenameCommandContext
} from './inline-chat-git-rename-commands'
import {
  findLatestDeleteCommitBounded,
  findLatestDeleteCommitInRange
} from './inline-chat-git-rename-path-history'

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
