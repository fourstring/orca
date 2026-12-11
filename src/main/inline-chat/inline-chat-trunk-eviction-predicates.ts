import { mapWithConcurrency } from '../../shared/concurrency/map-with-concurrency'
import { isValidGitCommitSha } from '../../shared/inline-chat/inline-chat-path-validation'
import { gitExecFileAsync } from '../git/command-runner/git-exec-file'
import {
  batchCheckGitObjects,
  buildInlineChatGitExecOptions,
  type InlineChatGitCommandOptions
} from './inline-chat-anchor-git-commands'
import { isFatalGitTransportError, readGitExitCode } from './inline-chat-anchor-git-exec'
import type {
  InlineChatAnchorTrackingRecord,
  TrunkTrackingEvictionPredicates
} from './inline-chat-database-types'
import { isExistingCommit } from './inline-chat-git-commit-candidates'

export const KEEP_ALIVE_GIT_CONCURRENCY = 6

export type EvaluatedTrunkEvictionShas = {
  evaluatedShas: Set<string>
  headAncestorShas: Set<string>
  branchReachableShas: Set<string>
}

export const EMPTY_EVICTION_PREDICATES: TrunkTrackingEvictionPredicates = {
  headAncestorShas: new Set(),
  branchReachableShas: new Set(),
  evaluatedTrackingShas: new Map()
}

/**
 * Strict ancestry probe for eviction safety: ONLY exit 0 -> true and exit 1 -> false.
 * Exit 128 or any unexpected failure throws so the caller omits the row from `evaluatedTrackingShas`.
 */
async function isStrictGitCommitAncestor(
  repoRoot: string,
  ancestorSha: string,
  descendantSha: string,
  gitOptions: InlineChatGitCommandOptions
): Promise<boolean> {
  if (ancestorSha === descendantSha) {
    return true
  }
  const exec = gitOptions.gitExec ?? gitExecFileAsync
  try {
    await exec(
      ['merge-base', '--is-ancestor', ancestorSha, descendantSha],
      buildInlineChatGitExecOptions(repoRoot, gitOptions)
    )
    return true
  } catch (error) {
    if (isFatalGitTransportError(error, gitOptions.signal)) {
      throw error
    }
    if (readGitExitCode(error) === 1) {
      return false
    }
    throw error
  }
}

/**
 * Strict branch-reachability probe: throws on exit 128 or any non-zero failure so
 * eviction omits unverified rows from `evaluatedTrackingShas` rather than marking them unreachable.
 */
export async function isCommitReachableFromAnyBranch(
  repoRoot: string,
  commitSha: string,
  gitOptions: InlineChatGitCommandOptions = {}
): Promise<boolean> {
  if (!isValidGitCommitSha(commitSha)) {
    return false
  }
  const exec = gitOptions.gitExec ?? gitExecFileAsync
  const { stdout } = await exec(
    [
      'for-each-ref',
      `--contains=${commitSha}`,
      '--count=1',
      '--format=%(refname)',
      'refs/heads/',
      'refs/remotes/'
    ],
    buildInlineChatGitExecOptions(repoRoot, gitOptions)
  )
  return stdout.trim().length > 0
}

/**
 * Guard 6: Compute eviction predicates asynchronously OUTSIDE SQLite BEGIN IMMEDIATE.
 * Any row whose Git predicate check errors (including exit 128) is omitted from `evaluatedTrackingShas` (TOCTOU fail-safe).
 */
export async function evaluateTrunkEvictionPredicatesForShas(params: {
  repoRoot: string
  headSha: string
  uniqueShas: readonly string[]
  gitOptions: InlineChatGitCommandOptions
}): Promise<EvaluatedTrunkEvictionShas> {
  const evaluatedShas = new Set<string>()
  const headAncestorShas = new Set<string>()
  const branchReachableShas = new Set<string>()
  if (params.uniqueShas.length === 0) {
    return { evaluatedShas, headAncestorShas, branchReachableShas }
  }

  const validShas: string[] = []
  for (const sha of params.uniqueShas) {
    if (isValidGitCommitSha(sha)) {
      validShas.push(sha)
    } else {
      evaluatedShas.add(sha)
    }
  }

  const batchMap = await batchCheckGitObjects(
    params.repoRoot,
    validShas.map((sha) => `${sha}^{commit}`),
    params.gitOptions
  )

  const existingShas: string[] = []
  for (const sha of validShas) {
    if (isExistingCommit(batchMap, sha)) {
      existingShas.push(sha)
    } else {
      evaluatedShas.add(sha)
    }
  }

  const evaluations = await mapWithConcurrency(
    existingShas,
    KEEP_ALIVE_GIT_CONCURRENCY,
    async (sha) => {
      try {
        const isHeadAncestor = await isStrictGitCommitAncestor(
          params.repoRoot,
          sha,
          params.headSha,
          params.gitOptions
        )
        if (isHeadAncestor) {
          return { sha, ok: true as const, isHeadAncestor: true, isBranchReachable: true }
        }
        const isBranchReachable = await isCommitReachableFromAnyBranch(
          params.repoRoot,
          sha,
          params.gitOptions
        )
        return { sha, ok: true as const, isHeadAncestor: false, isBranchReachable }
      } catch (error) {
        if (isFatalGitTransportError(error, params.gitOptions.signal)) {
          throw error
        }
        return { sha, ok: false as const, isHeadAncestor: false, isBranchReachable: false }
      }
    }
  )

  for (const result of evaluations) {
    if (!result.ok) {
      continue
    }
    evaluatedShas.add(result.sha)
    if (result.isHeadAncestor) {
      headAncestorShas.add(result.sha)
    }
    if (result.isBranchReachable) {
      branchReachableShas.add(result.sha)
    }
  }

  return { evaluatedShas, headAncestorShas, branchReachableShas }
}

export function buildAnchorEvictionPredicates(
  existingRows: readonly InlineChatAnchorTrackingRecord[],
  targetBranchRef: string,
  evaluated: EvaluatedTrunkEvictionShas
): TrunkTrackingEvictionPredicates {
  const evaluatedTrackingShas = new Map<string, string>()
  const headAncestorShas = new Set<string>()
  const branchReachableShas = new Set<string>()
  for (const row of existingRows) {
    if (row.branchRef === targetBranchRef || !evaluated.evaluatedShas.has(row.trackingCommitSha)) {
      continue
    }
    evaluatedTrackingShas.set(row.branchRef, row.trackingCommitSha)
    if (evaluated.headAncestorShas.has(row.trackingCommitSha)) {
      headAncestorShas.add(row.trackingCommitSha)
    }
    if (evaluated.branchReachableShas.has(row.trackingCommitSha)) {
      branchReachableShas.add(row.trackingCommitSha)
    }
  }
  return { headAncestorShas, branchReachableShas, evaluatedTrackingShas }
}
