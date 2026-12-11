import type { CachedDeleteCommit, CachedLatestAddCommit } from './inline-chat-git-rename-cache'
import {
  LOG_ISOLATION_ARGS,
  readSingleCommitRenames,
  runPass2CommitPairRenames,
  type RenameCommandContext
} from './inline-chat-git-rename-commands'
import type { AncestryPair } from './inline-chat-git-rename-dag'
import {
  mapWithConcurrency,
  RENAME_GIT_CONFIG_ARGS,
  RENAME_HELPER_CONCURRENCY,
  runCachedRenameCommand,
  runSafeIsCommitAncestor
} from './inline-chat-git-rename-exec'
import {
  isPureAddStatus,
  isPureDeleteStatus,
  parseGitLogNameStatusZ,
  type ParsedGitLogNameStatusCommit
} from './inline-chat-git-rename-parsing'

export type RenameAwayProofOutcome = {
  proven: boolean
  renameLimitExceeded: boolean
  timedOut: boolean
}

export type LatestAddCommitCommandResult = {
  addCommit: CachedLatestAddCommit | null
  timedOut: boolean
}

export function ancestryKey(ancestorSha: string, descendantSha: string): string {
  return `${ancestorSha}\0${descendantSha}`
}

function findMatchingNonMergePathCommit(
  stdout: string,
  filePath: string,
  matchesStatus: (statusCode: string) => boolean
): ParsedGitLogNameStatusCommit | null {
  return (
    parseGitLogNameStatusZ(stdout).find(
      (commit) =>
        commit.commitSha !== null &&
        commit.parentShas.length <= 1 &&
        commit.changes.some(
          (change) =>
            change.kind === 'other' && change.path === filePath && matchesStatus(change.statusCode)
        )
    ) ?? null
  )
}

/** Find the latest non-merge commit that added `lookupPath` (never matching empty-change merges). */
export async function findLatestAddCommitForPath(
  ctx: RenameCommandContext,
  targetCommitSha: string,
  lookupPath: string
): Promise<LatestAddCommitCommandResult> {
  const outcome = await runCachedRenameCommand(
    ctx,
    ctx.cacheStore.latestAddCommits,
    `${targetCommitSha}\0${lookupPath}`,
    [
      '--literal-pathspecs',
      ...RENAME_GIT_CONFIG_ARGS,
      '-c',
      'log.follow=false',
      'log',
      '--no-merges',
      '--diff-filter=A',
      '--name-status',
      ...LOG_ISOLATION_ARGS,
      '--format=COMMIT:%H %P',
      '-z',
      '--max-count=1',
      targetCommitSha,
      '--',
      lookupPath
    ],
    ctx.config.pass2TimeoutMs,
    (stdout) => {
      const matched = findMatchingNonMergePathCommit(stdout, lookupPath, isPureAddStatus)
      const addCommit: CachedLatestAddCommit | null =
        matched && matched.commitSha !== null
          ? {
              commitSha: matched.commitSha,
              firstParentSha: matched.parentShas[0] ?? null,
              isRoot: matched.parentShas.length === 0
            }
          : null
      return { value: addCommit }
    }
  )
  return outcome.kind === 'ok'
    ? { timedOut: false, addCommit: outcome.value }
    : { timedOut: outcome.kind === 'timed-out', addCommit: null }
}

async function findLatestDeleteCommit(
  ctx: RenameCommandContext,
  refSha: string | null,
  upperSha: string,
  filePath: string
): Promise<{ deleteCommit: CachedDeleteCommit | null; missing: boolean; timedOut: boolean }> {
  const outcome = await runCachedRenameCommand(
    ctx,
    ctx.cacheStore.latestDeleteCommits,
    `${refSha ?? ''}\0${upperSha}\0${filePath}`,
    [
      '--literal-pathspecs',
      ...RENAME_GIT_CONFIG_ARGS,
      '-c',
      'log.follow=false',
      'log',
      '--no-merges',
      '--diff-filter=D',
      '--name-status',
      ...LOG_ISOLATION_ARGS,
      '--format=COMMIT:%H %P',
      '-z',
      '--max-count=1',
      refSha === null ? upperSha : `${refSha}..${upperSha}`,
      '--',
      filePath
    ],
    ctx.config.pass2TimeoutMs,
    (stdout) => {
      const matched = findMatchingNonMergePathCommit(stdout, filePath, isPureDeleteStatus)
      return {
        value: matched && matched.commitSha !== null ? { commitSha: matched.commitSha } : null
      }
    }
  )
  return outcome.kind === 'ok'
    ? { timedOut: false, missing: false, deleteCommit: outcome.value }
    : {
        timedOut: outcome.kind === 'timed-out',
        missing: outcome.kind === 'missing',
        deleteCommit: null
      }
}

/** Resolve unique ancestry pairs with bounded concurrency and fail-open timeout handling. */
export async function resolveAncestryPairsBounded(
  cmdCtx: RenameCommandContext,
  pairs: readonly AncestryPair[],
  memo: Map<string, boolean>
): Promise<{ timedOut: boolean }> {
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
    return { timedOut: false }
  }
  let timedOut = false
  const results = await mapWithConcurrency(
    uniquePending,
    RENAME_HELPER_CONCURRENCY,
    async (pair) => {
      const check = await runSafeIsCommitAncestor(cmdCtx, pair.ancestorSha, pair.descendantSha)
      if (check.timedOut) {
        timedOut = true
      }
      return {
        key: ancestryKey(pair.ancestorSha, pair.descendantSha),
        timedOut: check.timedOut,
        isAncestor: check.isAncestor
      }
    }
  )
  for (const item of results) {
    if (!item.timedOut) {
      memo.set(item.key, item.isAncestor)
    }
  }
  return { timedOut }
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

    const deleteResult = await findLatestDeleteCommit(cmdCtx, refSha, addFirstParentSha, filePath)
    if (deleteResult.timedOut) {
      return finish({ proven: false, renameLimitExceeded, timedOut: true })
    }
    let deleteCommit = deleteResult.deleteCommit
    if (deleteCommit === null && deleteResult.missing && params.extraInspectionCommitSha) {
      const fallbackDelete = await findLatestDeleteCommit(cmdCtx, null, addFirstParentSha, filePath)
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
