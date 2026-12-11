import { isValidGitCommitSha } from '../../shared/inline-chat/inline-chat-path-validation'
import type { CachedDeleteCommit, CachedLatestAddCommit } from './inline-chat-git-rename-cache'
import {
  DIFF_ISOLATION_ARGS,
  LOG_ISOLATION_ARGS,
  type RenameCommandContext
} from './inline-chat-git-rename-commands'
import {
  execRenameGitCommand,
  formatTimeoutCooldownKey,
  RENAME_GIT_CONFIG_ARGS,
  resolveRenameCacheScope,
  runCachedRenameCommand
} from './inline-chat-git-rename-exec'
import {
  isPureAddStatus,
  isPureDeleteStatus,
  parseGitLogNameStatusZ,
  type ParsedGitLogNameStatusCommit
} from './inline-chat-git-rename-parsing'

export type LatestAddCommitCommandResult = {
  addCommit: CachedLatestAddCommit | null
  timedOut: boolean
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
      return { value: addCommit, immutable: true }
    }
  )
  return outcome.kind === 'ok'
    ? { timedOut: false, addCommit: outcome.value }
    : { timedOut: outcome.kind === 'timed-out', addCommit: null }
}

/** Find the latest non-merge commit deleting `filePath` strictly within `refSha..upperSha`. */
export async function findLatestDeleteCommitInRange(
  ctx: RenameCommandContext,
  refSha: string,
  upperSha: string,
  filePath: string
): Promise<{ deleteCommit: CachedDeleteCommit | null; missing: boolean; timedOut: boolean }> {
  const outcome = await runCachedRenameCommand(
    ctx,
    ctx.cacheStore.latestDeleteCommits,
    `${refSha}\0${upperSha}\0${filePath}`,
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
      `${refSha}..${upperSha}`,
      '--',
      filePath
    ],
    ctx.config.pass2TimeoutMs,
    (stdout) => {
      const matched = findMatchingNonMergePathCommit(stdout, filePath, isPureDeleteStatus)
      return {
        value: matched && matched.commitSha !== null ? { commitSha: matched.commitSha } : null,
        immutable: true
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

/**
 * Scan at most `pass1MaxCount` non-merge ancestors of `upperSha` for a delete of `filePath` so
 * GC-pruned origin commits never trigger an unbounded history walk to root.
 */
export async function findLatestDeleteCommitBounded(
  ctx: RenameCommandContext,
  upperSha: string,
  filePath: string
): Promise<{ deleteCommit: CachedDeleteCommit | null; timedOut: boolean }> {
  const maxCount = ctx.config.pass1MaxCount
  const cache = resolveRenameCacheScope(ctx)
  const cacheKey = cache ? `${cache.scopeKey}\0bounded:${maxCount}\0${upperSha}\0${filePath}` : ''
  const cooldownKey = cache
    ? formatTimeoutCooldownKey(ctx.cacheStore.latestDeleteCommits.namespace, cacheKey)
    : ''
  if (cache) {
    const cached = ctx.cacheStore.latestDeleteCommits.get(cacheKey)
    if (cached.hit) {
      return { deleteCommit: cached.value, timedOut: false }
    }
    if (ctx.cacheStore.isTimeoutCooldownActive(cooldownKey, ctx.config.now())) {
      return { deleteCommit: null, timedOut: true }
    }
  }
  const startGeneration = ctx.cacheStore.getGeneration()
  const recordCooldown = (budgetExhausted?: boolean): void => {
    if (!budgetExhausted && cache && ctx.cacheStore.getGeneration() === startGeneration) {
      ctx.cacheStore.recordTimeoutCooldown(
        cooldownKey,
        cache.scopeKey,
        ctx.config.timeoutCooldownMs,
        ctx.config.now()
      )
    }
  }
  const revListOutcome = await execRenameGitCommand(
    ctx,
    ['rev-list', '--no-merges', `--max-count=${maxCount}`, upperSha],
    ctx.config.pass2TimeoutMs
  )
  if (revListOutcome.kind !== 'ok') {
    if (revListOutcome.kind === 'timed-out') {
      recordCooldown(revListOutcome.budgetExhausted)
    }
    return { deleteCommit: null, timedOut: revListOutcome.kind === 'timed-out' }
  }
  const commitShas = revListOutcome.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => isValidGitCommitSha(line))
  if (commitShas.length === 0) {
    if (cache && ctx.cacheStore.getGeneration() === startGeneration) {
      ctx.cacheStore.latestDeleteCommits.set(cacheKey, cache.scopeKey, null, true)
    }
    return { deleteCommit: null, timedOut: false }
  }
  const diffOutcome = await execRenameGitCommand(
    ctx,
    [
      '--literal-pathspecs',
      '-c',
      'core.quotePath=false',
      '-c',
      'diff.renames=false',
      '-c',
      'log.showSignature=false',
      'diff-tree',
      '--stdin',
      '--name-status',
      '--diff-filter=D',
      '-r',
      '-z',
      ...DIFF_ISOLATION_ARGS,
      '--format=COMMIT:%H %P',
      '--',
      filePath
    ],
    ctx.config.pass2TimeoutMs,
    { stdin: `${commitShas.join('\n')}\n` }
  )
  if (diffOutcome.kind !== 'ok') {
    if (diffOutcome.kind === 'timed-out') {
      recordCooldown(diffOutcome.budgetExhausted)
    }
    return { deleteCommit: null, timedOut: diffOutcome.kind === 'timed-out' }
  }
  const matched = findMatchingNonMergePathCommit(diffOutcome.stdout, filePath, isPureDeleteStatus)
  const deleteCommit =
    matched && matched.commitSha !== null ? { commitSha: matched.commitSha } : null
  if (cache && ctx.cacheStore.getGeneration() === startGeneration) {
    ctx.cacheStore.latestDeleteCommits.set(cacheKey, cache.scopeKey, deleteCommit, true)
  }
  return { deleteCommit, timedOut: false }
}
