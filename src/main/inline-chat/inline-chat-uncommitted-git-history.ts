import { isValidGitCommitSha } from '../../shared/inline-chat/inline-chat-path-validation'
import { gitExecFileAsync } from '../git/command-runner/git-exec-file'
import { isMaxBufferOverflowError } from '../git/command-runner/process-capture/max-buffer-overflow'
import { MAX_GIT_SHOW_BYTES } from '../git/source-control/git-show-max-bytes'
import {
  buildInlineChatGitExecOptions,
  isFatalGitTransportError,
  readGitExitCode,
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

const GIT_LOG_NAME_STATUS_ARGS = [
  '-c',
  'core.quotePath=false',
  '-c',
  'diff.renames=true',
  'log',
  '--no-show-signature',
  '--no-ext-diff',
  '--no-textconv',
  '--root',
  '-m',
  '-M',
  '-l2000',
  '--name-status',
  '-z',
  '--topo-order',
  '--reverse'
] as const

const GIT_DIFF_NAME_STATUS_ARGS = [
  '-c',
  'core.quotePath=false',
  '-c',
  'diff.renames=true',
  'diff',
  '--no-ext-diff',
  '--no-textconv',
  '-M',
  '-l2000',
  '--name-status',
  '-z'
] as const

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
    if (isFatalGitTransportError(error, options.signal)) {
      throw error
    }
    const exitCode = readGitExitCode(error)
    if (exitCode === 1 || exitCode === 128) {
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
    if (isFatalGitTransportError(error, options.signal)) {
      throw error
    }
    const exitCode = readGitExitCode(error)
    if (exitCode === 1 || exitCode === 128) {
      return false
    }
    throw error
  }
}

async function readDiffNameStatus(
  repoRoot: string,
  extraArgs: readonly string[],
  options: InlineChatGitCommandOptions
): Promise<GitCommitPathChange[] | null> {
  const exec = options.gitExec ?? gitExecFileAsync
  try {
    const { stdout } = await exec(
      [...GIT_DIFF_NAME_STATUS_ARGS, ...extraArgs],
      buildInlineChatGitExecOptions(repoRoot, options, { maxBuffer: MAX_GIT_SHOW_BYTES })
    )
    return parseGitDiffNameStatusNullOutput(stdout)
  } catch (error) {
    if (isFatalGitTransportError(error, options.signal)) {
      throw error
    }
    if (isMaxBufferOverflowError(error)) {
      return null
    }
    const exitCode = readGitExitCode(error)
    if (exitCode === 1 || exitCode === 128) {
      return null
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
      fallbackFullScan: true
    }
  } catch (error) {
    if (isFatalGitTransportError(error, options.signal)) {
      throw error
    }
    const exitCode = readGitExitCode(error)
    if (exitCode === 1 || exitCode === 128) {
      return { commits: [], truncated: false, initialChanges: null, fallbackFullScan: false }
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
    return { commits: [], truncated: false, initialChanges: null, fallbackFullScan: false }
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
    if (truncated && baseCommitSha !== null && commits.length > 0) {
      initialChanges = await readDiffNameStatus(
        repoRoot,
        [baseCommitSha, commits[0].sha, '--'],
        options
      )
    }
    return { commits, truncated, initialChanges, fallbackFullScan: false }
  } catch (error) {
    if (isFatalGitTransportError(error, options.signal)) {
      throw error
    }
    if (isMaxBufferOverflowError(error)) {
      return readRevListFallback(repoRoot, rangeArg, maxCommits, options)
    }
    const exitCode = readGitExitCode(error)
    if (exitCode === 1 || exitCode === 128) {
      return { commits: [], truncated: false, initialChanges: null, fallbackFullScan: false }
    }
    throw error
  }
}

/** Read staged index path changes relative to `headSha` once per promotion run. */
export async function readStagedDiffChanges(
  repoRoot: string,
  headSha: string,
  options: InlineChatGitCommandOptions = {}
): Promise<GitCommitPathChange[] | null> {
  if (!isValidGitCommitSha(headSha)) {
    return null
  }
  return readDiffNameStatus(repoRoot, ['--cached', headSha, '--'], options)
}
