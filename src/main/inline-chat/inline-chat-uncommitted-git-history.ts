import { access } from 'node:fs/promises'
import { isValidGitCommitSha } from '../../shared/inline-chat/inline-chat-path-validation'
import { gitExecFileAsync } from '../git/command-runner/git-exec-file'
import { translateWslOutputPath } from '../git/command-runner/host-routing/wsl-path-translation'
import { isMaxBufferOverflowError } from '../git/command-runner/process-capture/max-buffer-overflow'
import { MAX_GIT_SHOW_BYTES } from '../git/source-control/git-show-max-bytes'
import { resolveRevParsePath } from '../git/worktrees/catalog/worktree-path-comparison'
import {
  buildInlineChatGitExecOptions,
  isFatalGitTransportError,
  readGitExitCode,
  resolveHostDiskFilePath,
  type InlineChatGitCommandOptions
} from './inline-chat-anchor-git-exec'
import {
  parseGitDiffNameStatusNullOutput,
  parseGitLogNameStatusNullOutput,
  type GitCommitChainSnapshot,
  type GitCommitPathChange
} from './inline-chat-uncommitted-history-parser'

export const DEFAULT_MAX_PROMOTION_COMMIT_SCAN = 32
export const DEFAULT_MAX_PROMOTION_REFLOG_ENTRIES = 5

const IN_PROGRESS_GIT_MARKERS = [
  'MERGE_HEAD',
  'rebase-merge',
  'rebase-apply',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD'
] as const

const MISSING_FS_CODES = new Set(['ENOENT', 'ENOTDIR'])

const GIT_COMMON_DIFF_ARGS = ['-c', 'core.quotePath=false', '-c', 'diff.renames=true'] as const
const GIT_RENAME_STATUS_FLAGS = [
  '--no-ext-diff',
  '--no-textconv',
  '-M',
  '-l2000',
  '--name-status',
  '-z'
] as const
const GIT_LOG_NAME_STATUS_ARGS = [
  ...GIT_COMMON_DIFF_ARGS,
  'log',
  '--no-show-signature',
  '--root',
  '-m',
  ...GIT_RENAME_STATUS_FLAGS,
  '--topo-order',
  '--reverse'
] as const
const GIT_DIFF_NAME_STATUS_ARGS = [
  ...GIT_COMMON_DIFF_ARGS,
  'diff',
  ...GIT_RENAME_STATUS_FLAGS
] as const

export type StagedDiffChangesResult = {
  changes: GitCommitPathChange[] | null
  degraded: boolean
}

function emptyDegradedSnapshot(): GitCommitChainSnapshot {
  return {
    commits: [],
    truncated: false,
    initialChanges: null,
    fallbackFullScan: false,
    degraded: true
  }
}

function isNonFatalGitExit(error: unknown, signal?: AbortSignal): boolean {
  if (isFatalGitTransportError(error, signal)) {
    throw error
  }
  const exitCode = readGitExitCode(error)
  return exitCode === 1 || exitCode === 128
}

function readErrnoCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return null
  }
  return typeof error.code === 'string' ? error.code : null
}

/** Read up to `maxEntries` recent HEAD reflog SHAs (newest first, deduplicated). Returns `[]` when reflog is unavailable. */
export async function readRecentHeadReflogShas(
  repoRoot: string,
  maxEntries: number,
  options: InlineChatGitCommandOptions = {}
): Promise<string[]> {
  if (maxEntries < 1) {
    return []
  }
  const exec = options.gitExec ?? gitExecFileAsync
  try {
    const { stdout } = await exec(
      ['reflog', '--no-show-signature', '-n', String(maxEntries), '--format=%H', 'HEAD'],
      buildInlineChatGitExecOptions(repoRoot, options)
    )
    const unique: string[] = []
    const seen = new Set<string>()
    for (const rawLine of stdout.split(/\r?\n/)) {
      const sha = rawLine.trim()
      if (isValidGitCommitSha(sha) && !seen.has(sha)) {
        seen.add(sha)
        unique.push(sha)
      }
    }
    return unique
  } catch (error) {
    if (isNonFatalGitExit(error, options.signal)) {
      return []
    }
    throw error
  }
}

/** Check whether `commitSha` is reachable from any local branch (`refs/heads/*`, Git >= 2.25). */
export async function isCommitReachableFromLocalBranch(
  repoRoot: string,
  commitSha: string,
  options: InlineChatGitCommandOptions = {}
): Promise<boolean> {
  if (!isValidGitCommitSha(commitSha)) {
    return false
  }
  const exec = options.gitExec ?? gitExecFileAsync
  try {
    const { stdout } = await exec(
      [
        'for-each-ref',
        `--contains=${commitSha}`,
        '--count=1',
        '--format=%(refname)',
        'refs/heads/'
      ],
      buildInlineChatGitExecOptions(repoRoot, options)
    )
    return stdout.trim().length > 0
  } catch (error) {
    if (isNonFatalGitExit(error, options.signal)) {
      return false
    }
    throw error
  }
}

/** Detect an in-progress merge, rebase, cherry-pick, or revert in the worktree's per-worktree `gitDir`. */
export async function hasInProgressWorktreeGitOperation(
  repoRoot: string,
  options: InlineChatGitCommandOptions = {}
): Promise<boolean> {
  const exec = options.gitExec ?? gitExecFileAsync
  let rawGitDir: string
  try {
    const { stdout } = await exec(
      ['rev-parse', '--git-dir'],
      buildInlineChatGitExecOptions(repoRoot, options)
    )
    rawGitDir = stdout.trim()
  } catch (error) {
    if (isNonFatalGitExit(error, options.signal)) {
      return true
    }
    throw error
  }
  if (rawGitDir.length === 0) {
    return true
  }
  const resolvedGitDir = resolveRevParsePath(repoRoot, rawGitDir)
  const hostGitDir = options.wslDistro
    ? translateWslOutputPath(resolvedGitDir, repoRoot, { wslDistro: options.wslDistro })
    : resolvedGitDir
  const flags = await Promise.all(
    IN_PROGRESS_GIT_MARKERS.map(async (marker) => {
      const markerPath = resolveHostDiskFilePath(
        hostGitDir,
        marker,
        options.wslDistro ? { wslDistro: options.wslDistro } : {}
      )
      try {
        await access(markerPath)
        return true
      } catch (error) {
        const code = readErrnoCode(error)
        return !(code && MISSING_FS_CODES.has(code))
      }
    })
  )
  return flags.includes(true)
}

async function readDiffNameStatus(
  repoRoot: string,
  extraArgs: readonly string[],
  options: InlineChatGitCommandOptions
): Promise<StagedDiffChangesResult> {
  const exec = options.gitExec ?? gitExecFileAsync
  try {
    const { stdout } = await exec(
      [...GIT_DIFF_NAME_STATUS_ARGS, ...extraArgs],
      buildInlineChatGitExecOptions(repoRoot, options, { maxBuffer: MAX_GIT_SHOW_BYTES })
    )
    return { changes: parseGitDiffNameStatusNullOutput(stdout), degraded: false }
  } catch (error) {
    if (isNonFatalGitExit(error, options.signal) || isMaxBufferOverflowError(error)) {
      return { changes: null, degraded: true }
    }
    throw error
  }
}

async function readRevListFallback(
  repoRoot: string,
  rangeArg: string,
  maxCommits: number,
  options: InlineChatGitCommandOptions
): Promise<GitCommitChainSnapshot> {
  const exec = options.gitExec ?? gitExecFileAsync
  try {
    const { stdout } = await exec(
      ['rev-list', '--topo-order', '--reverse', `--max-count=${maxCommits + 1}`, rangeArg, '--'],
      buildInlineChatGitExecOptions(repoRoot, options)
    )
    const shas = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(isValidGitCommitSha)
    const truncated = shas.length > maxCommits
    const bounded = truncated ? shas.slice(-maxCommits) : shas
    return {
      commits: bounded.map((sha) => ({ sha, changes: [] })),
      truncated,
      initialChanges: null,
      fallbackFullScan: true,
      degraded: true
    }
  } catch (error) {
    if (isNonFatalGitExit(error, options.signal)) {
      return emptyDegradedSnapshot()
    }
    throw error
  }
}

/** Read up to `maxCommits` commits along `baseCommitSha..tipSha` (or `tipSha` when unborn) oldest-to-newest. */
export async function readCommitChainChanges(
  repoRoot: string,
  baseCommitSha: string | null,
  tipSha: string,
  maxCommits: number,
  options: InlineChatGitCommandOptions = {}
): Promise<GitCommitChainSnapshot> {
  if (
    !isValidGitCommitSha(tipSha) ||
    (baseCommitSha !== null && !isValidGitCommitSha(baseCommitSha))
  ) {
    return emptyDegradedSnapshot()
  }
  const rangeArg = baseCommitSha === null ? tipSha : `${baseCommitSha}..${tipSha}`
  const exec = options.gitExec ?? gitExecFileAsync
  try {
    const { stdout } = await exec(
      [
        ...GIT_LOG_NAME_STATUS_ARGS,
        `--max-count=${maxCommits + 1}`,
        '--format=COMMIT:%H',
        rangeArg,
        '--'
      ],
      buildInlineChatGitExecOptions(repoRoot, options, { maxBuffer: MAX_GIT_SHOW_BYTES })
    )
    const parsed = parseGitLogNameStatusNullOutput(stdout)
    const truncated = parsed.length > maxCommits
    const commits = truncated ? parsed.slice(-maxCommits) : parsed
    let initialChanges: GitCommitPathChange[] | null = null
    let degraded = false
    if (truncated && baseCommitSha !== null && commits.length > 0) {
      const diffResult = await readDiffNameStatus(
        repoRoot,
        [baseCommitSha, commits[0].sha, '--'],
        options
      )
      initialChanges = diffResult.changes
      degraded = diffResult.degraded
    }
    return { commits, truncated, initialChanges, fallbackFullScan: false, degraded }
  } catch (error) {
    if (isFatalGitTransportError(error, options.signal)) {
      throw error
    }
    if (isMaxBufferOverflowError(error)) {
      return readRevListFallback(repoRoot, rangeArg, maxCommits, options)
    }
    if (isNonFatalGitExit(error, options.signal)) {
      return emptyDegradedSnapshot()
    }
    throw error
  }
}

/** Read staged index path changes relative to `headSha` once per promotion run. */
export async function readStagedDiffChanges(
  repoRoot: string,
  headSha: string,
  options: InlineChatGitCommandOptions = {}
): Promise<StagedDiffChangesResult> {
  if (!isValidGitCommitSha(headSha)) {
    return { changes: null, degraded: true }
  }
  return readDiffNameStatus(repoRoot, ['--cached', headSha, '--'], options)
}
