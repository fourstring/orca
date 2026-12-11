import type {
  CachedLatestAddCommit,
  CachedPass1History,
  CachedPass2RecentLog,
  Pass2CommitRenameEdge
} from './inline-chat-git-rename-cache'
import {
  RENAME_GIT_CONFIG_ARGS,
  runCachedRenameCommand,
  unwrapRenamePairOutcome,
  type RenameCommandConfig,
  type RenameCommandContext,
  type RenamePairCommandResult
} from './inline-chat-git-rename-exec'
import {
  extractPass1Lineage,
  hasGitRenameLimitWarning,
  parseGitDiffRenamesZ,
  parseGitLogNameStatusZ
} from './inline-chat-git-rename-parsing'

export type { RenameCommandConfig, RenameCommandContext, RenamePairCommandResult }

export type Pass1CommandResult = CachedPass1History & { timedOut: boolean }
export type Pass2RecentLogCommandResult = CachedPass2RecentLog & { timedOut: boolean }
export type LatestAddCommitCommandResult = {
  addCommit: CachedLatestAddCommit | null
  timedOut: boolean
}

export async function runPass1FollowHistory(
  ctx: RenameCommandContext,
  targetCommitSha: string,
  lookupPath: string
): Promise<Pass1CommandResult> {
  const { config } = ctx
  const outcome = await runCachedRenameCommand(
    ctx,
    ctx.cacheStore.pass1History,
    `${targetCommitSha}\0${lookupPath}\0${config.pass1MaxCount}\0${config.renameLimit}`,
    [
      '--literal-pathspecs',
      ...RENAME_GIT_CONFIG_ARGS,
      'log',
      '--follow',
      '--first-parent',
      '--name-status',
      '-M',
      `-l${config.renameLimit}`,
      '-z',
      '--format=COMMIT:%H %P',
      `--max-count=${config.pass1MaxCount}`,
      targetCommitSha,
      '--',
      lookupPath
    ],
    config.pass1TimeoutMs,
    (stdout, stderr) => {
      const lineage = extractPass1Lineage(parseGitLogNameStatusZ(stdout), lookupPath)
      return {
        value: { ...lineage, renameLimitExceeded: hasGitRenameLimitWarning(stderr) }
      }
    }
  )
  return outcome.kind === 'ok'
    ? { timedOut: false, ...outcome.value }
    : {
        timedOut: outcome.kind === 'timed-out',
        historicalPaths: [],
        renameSteps: [],
        birth: null,
        renameLimitExceeded: false
      }
}

export async function runPass2RecentCommitRenames(
  ctx: RenameCommandContext,
  targetCommitSha: string
): Promise<Pass2RecentLogCommandResult> {
  const { config } = ctx
  const outcome = await runCachedRenameCommand(
    ctx,
    ctx.cacheStore.pass2RecentLog,
    `${targetCommitSha}\0${config.pass2MaxCommitCount}\0${config.renameLimit}`,
    [
      ...RENAME_GIT_CONFIG_ARGS,
      'log',
      '-n',
      String(config.pass2MaxCommitCount),
      '--name-status',
      '--diff-filter=R',
      '-M',
      `-l${config.renameLimit}`,
      '--format=COMMIT:%H %P',
      '-z',
      targetCommitSha
    ],
    config.pass2TimeoutMs,
    (stdout, stderr) => {
      const edges: Pass2CommitRenameEdge[] = []
      for (const commit of parseGitLogNameStatusZ(stdout)) {
        for (const change of commit.changes) {
          if (change.kind === 'rename') {
            edges.push({
              commitSha: commit.commitSha,
              oldPath: change.oldPath,
              newPath: change.newPath
            })
          }
        }
      }
      return { value: { edges, renameLimitExceeded: hasGitRenameLimitWarning(stderr) } }
    }
  )
  return outcome.kind === 'ok'
    ? { timedOut: false, ...outcome.value }
    : { timedOut: outcome.kind === 'timed-out', edges: [], renameLimitExceeded: false }
}

export async function runPass2CommitPairRenames(
  ctx: RenameCommandContext,
  refSha: string,
  targetCommitSha: string
): Promise<RenamePairCommandResult> {
  const { config } = ctx
  return unwrapRenamePairOutcome(
    await runCachedRenameCommand(
      ctx,
      ctx.cacheStore.pass2PairDiffs,
      `${refSha}\0${targetCommitSha}\0${config.renameLimit}`,
      [
        ...RENAME_GIT_CONFIG_ARGS,
        'diff',
        '--name-status',
        '--diff-filter=R',
        '-M',
        `-l${config.renameLimit}`,
        '-z',
        '--no-ext-diff',
        '--no-textconv',
        refSha,
        targetCommitSha
      ],
      config.pass2TimeoutMs,
      (stdout, stderr) => ({
        value: {
          renames: parseGitDiffRenamesZ(stdout),
          renameLimitExceeded: hasGitRenameLimitWarning(stderr)
        }
      })
    )
  )
}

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
      '-c',
      'core.quotePath=false',
      'log',
      '--diff-filter=A',
      '-c',
      '--name-status',
      '--format=COMMIT:%H %P',
      '-z',
      '--max-count=1',
      targetCommitSha,
      '--',
      lookupPath
    ],
    ctx.config.pass2TimeoutMs,
    (stdout) => {
      const first = parseGitLogNameStatusZ(stdout).find((commit) => commit.commitSha !== null)
      const addCommit: CachedLatestAddCommit | null =
        first && first.commitSha !== null
          ? {
              commitSha: first.commitSha,
              isRoot: first.parentShas.length === 0,
              isMerge: first.parentShas.length >= 2
            }
          : null
      return { value: addCommit }
    }
  )
  return outcome.kind === 'ok'
    ? { timedOut: false, addCommit: outcome.value }
    : { timedOut: outcome.kind === 'timed-out', addCommit: null }
}

export async function readSingleCommitRenames(
  ctx: RenameCommandContext,
  commitSha: string
): Promise<RenamePairCommandResult> {
  const { config } = ctx
  return unwrapRenamePairOutcome(
    await runCachedRenameCommand(
      ctx,
      ctx.cacheStore.commitRenames,
      `${commitSha}\0${config.renameLimit}`,
      [
        ...RENAME_GIT_CONFIG_ARGS,
        'diff-tree',
        '--no-commit-id',
        '--name-status',
        '--diff-filter=R',
        '-M',
        `-l${config.renameLimit}`,
        '-z',
        '-r',
        commitSha
      ],
      config.pass2TimeoutMs,
      (stdout, stderr) => {
        const renameLimitExceeded = hasGitRenameLimitWarning(stderr)
        return {
          value: { renames: parseGitDiffRenamesZ(stdout), renameLimitExceeded },
          immutable: !renameLimitExceeded
        }
      }
    )
  )
}
