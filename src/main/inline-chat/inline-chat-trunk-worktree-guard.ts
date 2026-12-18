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

/**
 * Map a trunk ref (`refs/heads/<b...>` or `refs/remotes/<r>/<b...>`) to its local `refs/heads/<b...>` counterpart.
 * When `remoteNames` is provided, matches the longest configured remote prefix so remote names containing `/`
 * (e.g. `team/fork`) are never misparsed as part of the local branch name.
 */
export function extractLocalTrunkBranchRef(
  trunkRef: string,
  remoteNames?: readonly string[]
): string | null {
  if (!isValidInlineChatTrunkBranchRef(trunkRef)) {
    return null
  }
  if (trunkRef.startsWith('refs/heads/')) {
    return trunkRef
  }
  const withoutPrefix = trunkRef.slice('refs/remotes/'.length)
  if (remoteNames !== undefined) {
    let bestRemote = ''
    for (const remote of remoteNames) {
      if (remote.length > bestRemote.length && withoutPrefix.startsWith(`${remote}/`)) {
        bestRemote = remote
      }
    }
    if (!bestRemote) {
      return null
    }
    const localRef = `refs/heads/${withoutPrefix.slice(bestRemote.length + 1)}`
    return isValidInlineChatTrunkBranchRef(localRef) ? localRef : null
  }
  const slashIndex = withoutPrefix.indexOf('/')
  if (slashIndex <= 0) {
    return null
  }
  const localRef = `refs/heads/${withoutPrefix.slice(slashIndex + 1)}`
  return isValidInlineChatTrunkBranchRef(localRef) ? localRef : null
}

async function listGitRemoteNames(
  repoRoot: string,
  gitOptions: InlineChatGitCommandOptions
): Promise<string[]> {
  const exec = gitOptions.gitExec ?? gitExecFileAsync
  try {
    const { stdout } = await exec(['remote'], buildInlineChatGitExecOptions(repoRoot, gitOptions))
    return splitOutputLines(stdout).filter((name) => name.length > 0)
  } catch (error) {
    if (isFatalGitTransportError(error, gitOptions.signal)) {
      throw error
    }
    return []
  }
}

async function resolveVerifiedTrunkRef(
  repoIdentity: InlineChatGitRepoIdentity,
  liveBranchRef: string,
  headSha: string,
  gitOptions: InlineChatGitCommandOptions,
  getWorktreeBaseRef?: WorktreeBaseRefResolver
): Promise<{ trunkRef: string; trunkSha: string } | null> {
  const resolveRefSha = (refName: string): Promise<string | null> =>
    refName === liveBranchRef
      ? Promise.resolve(headSha)
      : isValidInlineChatTrunkBranchRef(refName)
        ? runOptionalGitShaQuery(
            repoIdentity.repoRoot,
            ['rev-parse', '--verify', '-q', `${refName}^{commit}`],
            gitOptions
          )
        : Promise.resolve(null)

  if (
    !getWorktreeBaseRef &&
    repoIdentity.trunkRef &&
    isValidInlineChatTrunkBranchRef(repoIdentity.trunkRef)
  ) {
    const existingSha = await resolveRefSha(repoIdentity.trunkRef)
    if (existingSha) {
      return { trunkRef: repoIdentity.trunkRef, trunkSha: existingSha }
    }
  }

  const worktreeBaseRef = getWorktreeBaseRef ? await getWorktreeBaseRef(repoIdentity) : undefined
  const candidateRef = await resolveTrunkRef(repoIdentity.repoRoot, {
    worktreeBaseRef,
    wslDistro: gitOptions.wslDistro,
    admissionTier: gitOptions.admissionTier,
    canStart: gitOptions.canStart,
    signal: gitOptions.signal,
    timeout: gitOptions.timeout,
    gitExec: gitOptions.gitExec
  })
  if (!candidateRef) {
    return null
  }
  const trunkSha = await resolveRefSha(candidateRef)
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
  let localTrunkRef: string | null = null
  if (resolvedTrunk.trunkRef.startsWith('refs/heads/')) {
    localTrunkRef = resolvedTrunk.trunkRef
  } else {
    const liveBranchName = params.liveBranchRef.slice('refs/heads/'.length)
    const remoteTail = resolvedTrunk.trunkRef.slice('refs/remotes/'.length)
    if (remoteTail.endsWith(`/${liveBranchName}`)) {
      const remoteNames = await listGitRemoteNames(params.repoIdentity.repoRoot, params.gitOptions)
      localTrunkRef = extractLocalTrunkBranchRef(resolvedTrunk.trunkRef, remoteNames)
    }
  }
  if (localTrunkRef && params.liveBranchRef === localTrunkRef) {
    return { branchRef: params.liveBranchRef, commitSha: params.headSha, isDirectHead: true }
  }
  const mergeBaseSha =
    params.headSha === resolvedTrunk.trunkSha
      ? params.headSha
      : await runOptionalGitShaQuery(
          params.repoIdentity.repoRoot,
          ['merge-base', params.headSha, resolvedTrunk.trunkSha],
          params.gitOptions
        )
  return mergeBaseSha
    ? { branchRef: resolvedTrunk.trunkRef, commitSha: mergeBaseSha, isDirectHead: false }
    : null
}
