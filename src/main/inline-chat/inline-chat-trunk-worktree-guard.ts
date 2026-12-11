import { lstat, stat } from 'node:fs/promises'
import { posix, win32 } from 'node:path'
import { isWindowsAbsolutePathLike } from '../../shared/file-access/cross-platform-path'
import { toWindowsWslPath } from '../../shared/file-access/wsl-paths'
import { isValidGitCommitSha } from '../../shared/inline-chat/inline-chat-path-validation'
import { gitExecFileAsync } from '../git/command-runner/git-exec-file'
import { looksLikePosixAbsolutePath } from '../git/worktrees/catalog/worktree-path-comparison'
import {
  buildInlineChatGitExecOptions,
  type InlineChatGitCommandOptions
} from './inline-chat-anchor-git-commands'
import { isFatalGitTransportError, readGitExitCode } from './inline-chat-anchor-git-exec'
import type { InlineChatGitRepoIdentity } from './inline-chat-repo-identity'
import { translateGitToplevelToHostPath } from './inline-chat-repo-identity-paths'
import { isValidInlineChatTrunkBranchRef, resolveTrunkRef } from './inline-chat-trunk-ref'

export const MID_OPERATION_GIT_MARKERS = [
  'MERGE_HEAD',
  'REBASE_HEAD',
  'rebase-merge',
  'rebase-apply',
  'BISECT_LOG',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD'
] as const

export type KeepAliveTrunkTarget = {
  branchRef: string
  commitSha: string
  isDirectHead: boolean
}

export type WorktreeBaseRefResolver = (
  repoIdentity: InlineChatGitRepoIdentity
) => string | null | undefined | Promise<string | null | undefined>

export type KeepAliveWorktreeProbeResult =
  | { ok: true; headSha: string; branchRef: string }
  | { ok: false }

const WORKTREE_PROBE_ARGS = [
  'rev-parse',
  '--git-dir',
  ...MID_OPERATION_GIT_MARKERS.flatMap((marker) => ['--git-path', marker]),
  'HEAD^{commit}',
  '--symbolic-full-name',
  'HEAD'
]

function readErrnoCode(error: unknown): string | null {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : null
}

function splitOutputLines(stdout: string): string[] {
  const trimmed = stdout.replace(/\r?\n$/, '')
  return trimmed.length === 0 ? [] : trimmed.split('\n').map((line) => line.replace(/\r$/, ''))
}

function resolveHostGitPath(
  repoRoot: string,
  rawPath: string,
  wslDistro?: string,
  platform: NodeJS.Platform = process.platform
): string {
  if (looksLikePosixAbsolutePath(rawPath)) {
    return translateGitToplevelToHostPath(rawPath, repoRoot, wslDistro)
  }
  if (isWindowsAbsolutePathLike(rawPath)) {
    return win32.normalize(rawPath)
  }
  const effectiveRoot =
    platform === 'win32' && wslDistro && looksLikePosixAbsolutePath(repoRoot)
      ? toWindowsWslPath(repoRoot, wslDistro)
      : repoRoot
  return isWindowsAbsolutePathLike(effectiveRoot)
    ? win32.resolve(effectiveRoot, rawPath)
    : posix.resolve(effectiveRoot, rawPath)
}

async function isMarkerPresentOrUnreadable(markerPath: string): Promise<boolean> {
  try {
    await lstat(markerPath)
    return true
  } catch (error) {
    // Fail closed on any error other than ENOENT (including ENOTDIR / EACCES).
    return readErrnoCode(error) !== 'ENOENT'
  }
}

async function runOptionalGitShaQuery(
  repoRoot: string,
  args: string[],
  gitOptions: InlineChatGitCommandOptions
): Promise<string | null> {
  const exec = gitOptions.gitExec ?? gitExecFileAsync
  try {
    const { stdout } = await exec(args, buildInlineChatGitExecOptions(repoRoot, gitOptions))
    const sha = splitOutputLines(stdout)[0]?.trim() ?? ''
    return isValidGitCommitSha(sha) ? sha : null
  } catch (error) {
    if (isFatalGitTransportError(error, gitOptions.signal)) {
      throw error
    }
    const exitCode = readGitExitCode(error)
    if (exitCode === 1 || exitCode === 128) {
      return null
    }
    throw error
  }
}

/**
 * Guards 2 & 3 in one `git rev-parse` subprocess: verifies live `HEAD`, attached branch ref,
 * per-worktree `gitDir` existence, and absence of all 7 mid-operation markers.
 */
export async function probeKeepAliveWorktreeState(params: {
  repoRoot: string
  expectedHeadSha: string
  expectedBranchRef: string
  gitOptions: InlineChatGitCommandOptions
}): Promise<KeepAliveWorktreeProbeResult> {
  const exec = params.gitOptions.gitExec ?? gitExecFileAsync
  let stdout: string
  try {
    const result = await exec(
      WORKTREE_PROBE_ARGS,
      buildInlineChatGitExecOptions(params.repoRoot, params.gitOptions)
    )
    stdout = result.stdout
  } catch (error) {
    if (isFatalGitTransportError(error, params.gitOptions.signal)) {
      throw error
    }
    return { ok: false }
  }

  const lines = splitOutputLines(stdout)
  const markerCount = MID_OPERATION_GIT_MARKERS.length
  if (
    lines.length !== markerCount + 3 ||
    lines.some((line) => line.length === 0 || line.startsWith('--'))
  ) {
    return { ok: false }
  }

  const liveHeadSha = lines[markerCount + 1]
  const liveBranchRef = lines[markerCount + 2]
  if (
    !isValidGitCommitSha(liveHeadSha) ||
    liveHeadSha !== params.expectedHeadSha ||
    !liveBranchRef.startsWith('refs/heads/') ||
    !isValidInlineChatTrunkBranchRef(liveBranchRef) ||
    liveBranchRef !== params.expectedBranchRef
  ) {
    return { ok: false }
  }

  const hostGitDir = resolveHostGitPath(params.repoRoot, lines[0], params.gitOptions.wslDistro)
  try {
    if (!(await stat(hostGitDir)).isDirectory()) {
      return { ok: false }
    }
  } catch {
    return { ok: false }
  }

  const markerPaths = lines
    .slice(1, markerCount + 1)
    .map((rawPath) => resolveHostGitPath(params.repoRoot, rawPath, params.gitOptions.wslDistro))
  const checks = await Promise.all(markerPaths.map(isMarkerPresentOrUnreadable))
  return checks.some(Boolean)
    ? { ok: false }
    : { ok: true, headSha: liveHeadSha, branchRef: liveBranchRef }
}

export function resolveGitRefCommitSha(
  repoRoot: string,
  refName: string,
  gitOptions: InlineChatGitCommandOptions = {}
): Promise<string | null> {
  if (!isValidInlineChatTrunkBranchRef(refName)) {
    return Promise.resolve(null)
  }
  return runOptionalGitShaQuery(
    repoRoot,
    ['rev-parse', '--verify', '-q', `${refName}^{commit}`],
    gitOptions
  )
}

export function resolveGitMergeBase(
  repoRoot: string,
  firstSha: string,
  secondSha: string,
  gitOptions: InlineChatGitCommandOptions = {}
): Promise<string | null> {
  if (!isValidGitCommitSha(firstSha) || !isValidGitCommitSha(secondSha)) {
    return Promise.resolve(null)
  }
  if (firstSha === secondSha) {
    return Promise.resolve(firstSha)
  }
  return runOptionalGitShaQuery(repoRoot, ['merge-base', firstSha, secondSha], gitOptions)
}

/** Map a trunk ref (`refs/heads/<b...>` or `refs/remotes/<r>/<b...>`) to its local `refs/heads/<b...>` counterpart. */
export function extractLocalTrunkBranchRef(trunkRef: string): string | null {
  if (!isValidInlineChatTrunkBranchRef(trunkRef)) {
    return null
  }
  if (trunkRef.startsWith('refs/heads/')) {
    return trunkRef
  }
  const withoutPrefix = trunkRef.slice('refs/remotes/'.length)
  const slashIndex = withoutPrefix.indexOf('/')
  if (slashIndex <= 0) {
    return null
  }
  const localRef = `refs/heads/${withoutPrefix.slice(slashIndex + 1)}`
  return isValidInlineChatTrunkBranchRef(localRef) ? localRef : null
}

async function resolveVerifiedTrunkRef(
  repoIdentity: InlineChatGitRepoIdentity,
  liveBranchRef: string,
  headSha: string,
  gitOptions: InlineChatGitCommandOptions,
  getWorktreeBaseRef?: WorktreeBaseRefResolver
): Promise<{ trunkRef: string; trunkSha: string } | null> {
  const trunkExecOptions = {
    ...(gitOptions.wslDistro ? { wslDistro: gitOptions.wslDistro } : {}),
    ...(gitOptions.admissionTier ? { admissionTier: gitOptions.admissionTier } : {}),
    ...(gitOptions.canStart ? { canStart: gitOptions.canStart } : {}),
    ...(gitOptions.signal ? { signal: gitOptions.signal } : {}),
    ...(gitOptions.timeout !== undefined ? { timeout: gitOptions.timeout } : {}),
    ...(gitOptions.gitExec ? { gitExec: gitOptions.gitExec } : {})
  }

  let candidateRef: string | null = null
  if (getWorktreeBaseRef) {
    const worktreeBaseRef = await getWorktreeBaseRef(repoIdentity)
    candidateRef = await resolveTrunkRef(repoIdentity.repoRoot, {
      ...trunkExecOptions,
      worktreeBaseRef
    })
  } else if (repoIdentity.trunkRef && isValidInlineChatTrunkBranchRef(repoIdentity.trunkRef)) {
    if (repoIdentity.trunkRef === liveBranchRef) {
      return { trunkRef: liveBranchRef, trunkSha: headSha }
    }
    const existingSha = await resolveGitRefCommitSha(
      repoIdentity.repoRoot,
      repoIdentity.trunkRef,
      gitOptions
    )
    if (existingSha) {
      return { trunkRef: repoIdentity.trunkRef, trunkSha: existingSha }
    }
    candidateRef = await resolveTrunkRef(repoIdentity.repoRoot, trunkExecOptions)
  } else {
    candidateRef = await resolveTrunkRef(repoIdentity.repoRoot, trunkExecOptions)
  }

  if (!candidateRef) {
    return null
  }
  if (candidateRef === liveBranchRef) {
    return { trunkRef: liveBranchRef, trunkSha: headSha }
  }
  const trunkSha = await resolveGitRefCommitSha(repoIdentity.repoRoot, candidateRef, gitOptions)
  return trunkSha ? { trunkRef: candidateRef, trunkSha } : null
}

/**
 * Guard 4: Resolve either local trunk (`HEAD` on local trunk) or merge-base with trunk / remote-tracking trunk.
 * Never returns a sibling feature branch ref.
 */
export async function resolveKeepAliveTrunkTarget(params: {
  repoIdentity: InlineChatGitRepoIdentity
  liveBranchRef: string
  headSha: string
  gitOptions: InlineChatGitCommandOptions
  getWorktreeBaseRef?: WorktreeBaseRefResolver
}): Promise<KeepAliveTrunkTarget | null> {
  const resolvedTrunk = await resolveVerifiedTrunkRef(
    params.repoIdentity,
    params.liveBranchRef,
    params.headSha,
    params.gitOptions,
    params.getWorktreeBaseRef
  )
  if (!resolvedTrunk) {
    return null
  }
  const localTrunkRef = extractLocalTrunkBranchRef(resolvedTrunk.trunkRef)
  if (localTrunkRef && params.liveBranchRef === localTrunkRef) {
    return { branchRef: params.liveBranchRef, commitSha: params.headSha, isDirectHead: true }
  }
  const mergeBaseSha = await resolveGitMergeBase(
    params.repoIdentity.repoRoot,
    params.headSha,
    resolvedTrunk.trunkSha,
    params.gitOptions
  )
  return mergeBaseSha
    ? { branchRef: resolvedTrunk.trunkRef, commitSha: mergeBaseSha, isDirectHead: false }
    : null
}
