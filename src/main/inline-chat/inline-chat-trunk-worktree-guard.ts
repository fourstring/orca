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

const MISSING_MARKER_CODES = new Set(['ENOENT', 'ENOTDIR'])

function readErrnoCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return null
  }
  return typeof error.code === 'string' ? error.code : null
}

function splitOutputLines(stdout: string): string[] {
  const trimmed = stdout.endsWith('\r\n')
    ? stdout.slice(0, -2)
    : stdout.endsWith('\n')
      ? stdout.slice(0, -1)
      : stdout
  if (trimmed.length === 0) {
    return []
  }
  return trimmed.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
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
    const code = readErrnoCode(error)
    // Fail closed if the filesystem cannot confirm the marker is absent.
    return !(code !== null && MISSING_MARKER_CODES.has(code))
  }
}

/**
 * Guard 3: Detect any mid-operation Git state in the per-worktree gitDir (never gitCommonDir).
 * Fails closed (returns true) when gitDir cannot be resolved or verified on disk.
 */
export async function hasActiveGitWorktreeOperation(
  repoRoot: string,
  gitOptions: InlineChatGitCommandOptions = {}
): Promise<boolean> {
  const exec = gitOptions.gitExec ?? gitExecFileAsync
  const args = ['rev-parse', '--git-dir']
  for (const marker of MID_OPERATION_GIT_MARKERS) {
    args.push('--git-path', marker)
  }
  let stdout: string
  try {
    const result = await exec(args, buildInlineChatGitExecOptions(repoRoot, gitOptions))
    stdout = result.stdout
  } catch (error) {
    if (isFatalGitTransportError(error, gitOptions.signal)) {
      throw error
    }
    return true
  }

  const lines = splitOutputLines(stdout)
  if (lines.length !== 1 + MID_OPERATION_GIT_MARKERS.length) {
    return true
  }
  if (lines.some((line) => line.length === 0 || line.startsWith('--'))) {
    return true
  }

  const [rawGitDir, ...rawMarkerPaths] = lines
  const hostGitDir = resolveHostGitPath(repoRoot, rawGitDir, gitOptions.wslDistro)
  try {
    const gitDirStats = await stat(hostGitDir)
    if (!gitDirStats.isDirectory()) {
      return true
    }
  } catch {
    return true
  }

  const hostMarkerPaths = rawMarkerPaths.map((rawPath) =>
    resolveHostGitPath(repoRoot, rawPath, gitOptions.wslDistro)
  )
  const checks = await Promise.all(hostMarkerPaths.map(isMarkerPresentOrUnreadable))
  return checks.some(Boolean)
}

export async function resolveGitRefCommitSha(
  repoRoot: string,
  refName: string,
  gitOptions: InlineChatGitCommandOptions = {}
): Promise<string | null> {
  if (!isValidInlineChatTrunkBranchRef(refName)) {
    return null
  }
  const exec = gitOptions.gitExec ?? gitExecFileAsync
  try {
    const { stdout } = await exec(
      ['rev-parse', '--verify', '-q', `${refName}^{commit}`],
      buildInlineChatGitExecOptions(repoRoot, gitOptions)
    )
    const sha = stdout.trim()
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

export async function resolveGitMergeBase(
  repoRoot: string,
  firstSha: string,
  secondSha: string,
  gitOptions: InlineChatGitCommandOptions = {}
): Promise<string | null> {
  if (!isValidGitCommitSha(firstSha) || !isValidGitCommitSha(secondSha)) {
    return null
  }
  if (firstSha === secondSha) {
    return firstSha
  }
  const exec = gitOptions.gitExec ?? gitExecFileAsync
  try {
    const { stdout } = await exec(
      ['merge-base', firstSha, secondSha],
      buildInlineChatGitExecOptions(repoRoot, gitOptions)
    )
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
    params.gitOptions,
    params.getWorktreeBaseRef
  )
  if (!resolvedTrunk) {
    return null
  }
  const localTrunkRef = extractLocalTrunkBranchRef(resolvedTrunk.trunkRef)
  if (localTrunkRef && params.liveBranchRef === localTrunkRef) {
    return {
      branchRef: params.liveBranchRef,
      commitSha: params.headSha,
      isDirectHead: true
    }
  }
  const mergeBaseSha = await resolveGitMergeBase(
    params.repoIdentity.repoRoot,
    params.headSha,
    resolvedTrunk.trunkSha,
    params.gitOptions
  )
  if (!mergeBaseSha) {
    return null
  }
  return {
    branchRef: resolvedTrunk.trunkRef,
    commitSha: mergeBaseSha,
    isDirectHead: false
  }
}
