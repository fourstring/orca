import type {
  CachedPass1History,
  CachedPass2CommitWindow,
  Pass2CommitRenamesNode
} from './inline-chat-git-rename-cache'
import {
  parseRevListParents,
  sortCommitDagTopologicallyNewestFirst
} from './inline-chat-git-rename-dag'
import {
  execRenameGitCommand,
  formatTimeoutCooldownKey,
  RENAME_GIT_CONFIG_ARGS,
  resolveRenameCacheScope,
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
  parseGitLogNameStatusZ,
  type GitPathRenamePair
} from './inline-chat-git-rename-parsing'

export type { RenameCommandConfig, RenameCommandContext, RenamePairCommandResult }

export type Pass1CommandResult = CachedPass1History & { timedOut: boolean }
export type Pass2CommitWindowCommandResult = CachedPass2CommitWindow & { timedOut: boolean }

export const DIFF_ISOLATION_ARGS = ['--no-ext-diff', '--no-textconv'] as const
export const LOG_ISOLATION_ARGS = ['--no-ext-diff', '--no-textconv', '--no-show-signature'] as const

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
      '-m',
      '--name-status',
      '-M',
      `-l${config.renameLimit}`,
      '-z',
      ...LOG_ISOLATION_ARGS,
      '--format=COMMIT:%H %P',
      `--max-count=${config.pass1MaxCount}`,
      targetCommitSha,
      '--',
      lookupPath
    ],
    config.pass1TimeoutMs,
    (stdout, stderr) => {
      const lineage = extractPass1Lineage(parseGitLogNameStatusZ(stdout), lookupPath)
      const renameLimitExceeded = hasGitRenameLimitWarning(stderr)
      return { value: { ...lineage, renameLimitExceeded }, immutable: !renameLimitExceeded }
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

/**
 * Strictly inspect at most `pass2MaxCommitCount` commits via `rev-list --parents --max-count=<N>`
 * piped as per-parent `<commit> <parent>` edges into `diff-tree --stdin --diff-filter=R`, returning
 * topologically sorted newest-first nodes with per-parent rename edges kept separate.
 */
export async function runPass2CommitWindowRenames(
  ctx: RenameCommandContext,
  revListArgs: readonly string[],
  windowCacheTag: string
): Promise<Pass2CommitWindowCommandResult> {
  const { config } = ctx
  const cache = resolveRenameCacheScope(ctx)
  const cacheKey = cache
    ? `${cache.scopeKey}\0${windowCacheTag}\0${config.pass2MaxCommitCount}\0${config.renameLimit}`
    : ''
  const cooldownKey = cache
    ? formatTimeoutCooldownKey(ctx.cacheStore.pass2CommitWindows.namespace, cacheKey)
    : ''
  if (cache) {
    const cached = ctx.cacheStore.pass2CommitWindows.get(cacheKey)
    if (cached.hit) {
      return { timedOut: false, ...cached.value }
    }
    if (ctx.cacheStore.isTimeoutCooldownActive(cooldownKey, config.now())) {
      return { timedOut: true, nodes: [], renameLimitExceeded: false }
    }
  }

  const startGeneration = ctx.cacheStore.getGeneration()
  const recordCooldown = (budgetExhausted?: boolean): void => {
    if (!budgetExhausted && cache && ctx.cacheStore.getGeneration() === startGeneration) {
      ctx.cacheStore.recordTimeoutCooldown(
        cooldownKey,
        cache.scopeKey,
        config.timeoutCooldownMs,
        config.now()
      )
    }
  }
  const revListOutcome = await execRenameGitCommand(
    ctx,
    ['rev-list', '--parents', `--max-count=${config.pass2MaxCommitCount}`, ...revListArgs],
    config.pass2TimeoutMs
  )
  if (revListOutcome.kind !== 'ok') {
    if (revListOutcome.kind === 'timed-out') {
      recordCooldown(revListOutcome.budgetExhausted)
    }
    return { timedOut: revListOutcome.kind === 'timed-out', nodes: [], renameLimitExceeded: false }
  }
  const orderedDag = sortCommitDagTopologicallyNewestFirst(
    parseRevListParents(revListOutcome.stdout)
  )
  if (orderedDag.length === 0) {
    const empty: CachedPass2CommitWindow = { nodes: [], renameLimitExceeded: false }
    if (cache && ctx.cacheStore.getGeneration() === startGeneration) {
      ctx.cacheStore.pass2CommitWindows.set(cacheKey, cache.scopeKey, empty, true)
    }
    return { timedOut: false, ...empty }
  }

  const stdinLines: string[] = []
  const seenEdges = new Set<string>()
  for (const node of orderedDag) {
    for (const parentSha of node.parentShas) {
      const edgeKey = `${node.commitSha}\0${parentSha}`
      if (!seenEdges.has(edgeKey)) {
        seenEdges.add(edgeKey)
        stdinLines.push(`${node.commitSha} ${parentSha}`)
      }
    }
  }
  if (stdinLines.length === 0) {
    const emptyNodes: Pass2CommitRenamesNode[] = orderedDag.map((node) => ({
      commitSha: node.commitSha,
      parentEdges: []
    }))
    const empty: CachedPass2CommitWindow = { nodes: emptyNodes, renameLimitExceeded: false }
    if (cache && ctx.cacheStore.getGeneration() === startGeneration) {
      ctx.cacheStore.pass2CommitWindows.set(cacheKey, cache.scopeKey, empty, true)
    }
    return { timedOut: false, ...empty }
  }

  const stdin = `${stdinLines.join('\n')}\n`
  const diffTreeOutcome = await execRenameGitCommand(
    ctx,
    [
      ...RENAME_GIT_CONFIG_ARGS,
      'diff-tree',
      '--stdin',
      '--name-status',
      '--diff-filter=R',
      '-M',
      `-l${config.renameLimit}`,
      '-r',
      '-z',
      ...DIFF_ISOLATION_ARGS,
      '--format=COMMIT:%H %P'
    ],
    config.pass2TimeoutMs,
    { stdin }
  )
  if (diffTreeOutcome.kind !== 'ok') {
    if (diffTreeOutcome.kind === 'timed-out') {
      recordCooldown(diffTreeOutcome.budgetExhausted)
    }
    return { timedOut: diffTreeOutcome.kind === 'timed-out', nodes: [], renameLimitExceeded: false }
  }

  const renamesByEdge = new Map<string, GitPathRenamePair[]>()
  for (const commit of parseGitLogNameStatusZ(diffTreeOutcome.stdout)) {
    const parentSha = commit.parentShas[0]
    if (commit.commitSha === null || parentSha === undefined) {
      continue
    }
    const edgeKey = `${commit.commitSha}\0${parentSha}`
    const list = renamesByEdge.get(edgeKey) ?? []
    renamesByEdge.set(edgeKey, list)
    for (const change of commit.changes) {
      if (
        change.kind === 'rename' &&
        !list.some((item) => item.oldPath === change.oldPath && item.newPath === change.newPath)
      ) {
        list.push({ oldPath: change.oldPath, newPath: change.newPath })
      }
    }
  }
  const nodes: Pass2CommitRenamesNode[] = orderedDag.map((node) => ({
    commitSha: node.commitSha,
    parentEdges: node.parentShas.map((parentSha) => ({
      parentSha,
      renames: renamesByEdge.get(`${node.commitSha}\0${parentSha}`) ?? []
    }))
  }))
  const result: CachedPass2CommitWindow = {
    nodes,
    renameLimitExceeded: hasGitRenameLimitWarning(diffTreeOutcome.stderr)
  }
  if (cache && ctx.cacheStore.getGeneration() === startGeneration) {
    ctx.cacheStore.pass2CommitWindows.set(
      cacheKey,
      cache.scopeKey,
      result,
      !result.renameLimitExceeded
    )
  }
  return { timedOut: false, ...result }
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
        ...DIFF_ISOLATION_ARGS,
        refSha,
        targetCommitSha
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
        ...DIFF_ISOLATION_ARGS,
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
