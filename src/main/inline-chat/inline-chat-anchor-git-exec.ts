import { readFile, stat } from 'node:fs/promises'
import { posix, win32 } from 'node:path'
import { isWindowsAbsolutePathLike } from '../../shared/file-access/cross-platform-path'
import { toWindowsWslPath } from '../../shared/file-access/wsl-paths'
import { UNTRANSLATED_GIT_OUTPUT_ENV } from '../../shared/git/commands/git-output-locale'
import {
  isValidGitCommitSha,
  normalizeInlineChatRelativePath
} from '../../shared/inline-chat/inline-chat-path-validation'
import type { GitAdmissionTier } from '../../shared/rpc-contract/source-control/git-admission-tier-params'
import { gitExecFileAsync } from '../git/command-runner/git-exec-file'
import type { GitBufferExecOptions, GitExecOptions } from '../git/command-runner/git-exec-options'
import { MAX_GIT_SHOW_BYTES } from '../git/source-control/git-show-max-bytes'
import { looksLikePosixAbsolutePath } from '../git/worktrees/catalog/worktree-path-comparison'
import {
  defaultAnchorResolverCacheStore,
  type InlineChatAnchorResolverCacheStore
} from './inline-chat-anchor-cache'
import {
  decodeLosslessUtf8Buffer,
  type InlineChatTextReadResult
} from './inline-chat-anchor-fingerprint'
import {
  isAbortError,
  isGitTimeoutError,
  isWslSkippedError
} from './inline-chat-git-error-classification'
import { computeAnchorFilePath, resolveProbeTarget } from './inline-chat-probe-target'
import type { InlineChatGitExec } from './inline-chat-trunk-ref'

export type InlineChatGitBufferExec = (
  args: string[],
  options: GitBufferExecOptions
) => Promise<{ stdout: Buffer }>

export type InlineChatGitCommandOptions = {
  repoCommonDirKey?: string
  gitCommonDir?: string
  wslDistro?: string
  admissionTier?: GitAdmissionTier
  canStart?: () => boolean
  signal?: AbortSignal
  timeout?: number
  gitExec?: InlineChatGitExec
  gitExecBuffer?: InlineChatGitBufferExec
  cacheStore?: InlineChatAnchorResolverCacheStore
  useCache?: boolean
}

const MISSING_FS_CODES = new Set(['ENOENT', 'ENOTDIR', 'EISDIR'])

export function readGitExitCode(error: unknown): number | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return null
  }
  return typeof error.code === 'number' ? error.code : null
}

function readErrnoCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return null
  }
  return typeof error.code === 'string' ? error.code : null
}

export function isFatalGitTransportError(error: unknown, signal?: AbortSignal): boolean {
  return isAbortError(error, signal) || isWslSkippedError(error) || isGitTimeoutError(error, signal)
}

export function resolveGitCacheScope(
  repoRoot: string,
  options: InlineChatGitCommandOptions
): { store: InlineChatAnchorResolverCacheStore; scopeKey: string } | null {
  const useCache =
    options.useCache ?? (options.gitExec === undefined && options.gitExecBuffer === undefined)
  if (!useCache) {
    return null
  }
  const store = options.cacheStore ?? defaultAnchorResolverCacheStore
  const scopeKey = options.repoCommonDirKey ?? repoRoot
  store.registerRepoScopePath(scopeKey, repoRoot, options.gitCommonDir)
  return { store, scopeKey }
}

export function buildInlineChatGitExecOptions(
  repoRoot: string,
  options: InlineChatGitCommandOptions = {},
  extra: Pick<GitExecOptions, 'stdin' | 'maxBuffer'> = {}
): GitExecOptions {
  return {
    cwd: repoRoot,
    env: { ...process.env, ...UNTRANSLATED_GIT_OUTPUT_ENV, GIT_OPTIONAL_LOCKS: '0' },
    ...(options.wslDistro ? { wslDistro: options.wslDistro } : {}),
    ...(options.admissionTier ? { admissionTier: options.admissionTier } : {}),
    ...(options.canStart ? { canStart: options.canStart } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    ...(extra.stdin !== undefined ? { stdin: extra.stdin } : {}),
    ...(extra.maxBuffer !== undefined ? { maxBuffer: extra.maxBuffer } : {})
  }
}

export function buildInlineChatGitBufferOptions(
  repoRoot: string,
  options: InlineChatGitCommandOptions = {}
): GitBufferExecOptions {
  return {
    cwd: repoRoot,
    maxBuffer: MAX_GIT_SHOW_BYTES,
    env: { ...process.env, ...UNTRANSLATED_GIT_OUTPUT_ENV, GIT_OPTIONAL_LOCKS: '0' },
    ...(options.wslDistro ? { wslDistro: options.wslDistro } : {}),
    ...(options.admissionTier ? { admissionTier: options.admissionTier } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {})
  }
}

export function buildGitBlobSpec(commitSha: string, anchorFilePath: string): string {
  if (!isValidGitCommitSha(commitSha)) {
    throw new Error(`Invalid Git commit SHA: ${commitSha}`)
  }
  return `${commitSha}:${normalizeInlineChatRelativePath(anchorFilePath)}`
}

export function buildGitIndexBlobSpec(anchorFilePath: string): string {
  return `:0:${normalizeInlineChatRelativePath(anchorFilePath)}`
}

/** Translate a workspace-relative POSIX path to a path relative to `repoRoot` (handling submodules/nested repos). */
export async function resolveRepoRelativeAnchorPath(
  workspaceRoot: string,
  filePath: string,
  repoRoot: string,
  platform: NodeJS.Platform = process.platform
): Promise<string> {
  const normalized = normalizeInlineChatRelativePath(filePath)
  const probe = await resolveProbeTarget(workspaceRoot, normalized, platform)
  const computed = await computeAnchorFilePath(probe, repoRoot, { platform })
  if (!computed) {
    throw new Error(`File path ${normalized} is outside repository root ${repoRoot}`)
  }
  return computed
}

export async function resolveGitHeadSha(
  repoRoot: string,
  options: InlineChatGitCommandOptions = {}
): Promise<string | null> {
  const exec = options.gitExec ?? gitExecFileAsync
  try {
    const { stdout } = await exec(
      ['rev-parse', '--verify', '-q', 'HEAD^{commit}'],
      buildInlineChatGitExecOptions(repoRoot, options)
    )
    const sha = stdout.trim()
    return isValidGitCommitSha(sha) ? sha : null
  } catch (error) {
    if (isFatalGitTransportError(error, options.signal)) {
      throw error
    }
    const exitCode = readGitExitCode(error)
    if (exitCode === 1 || exitCode === 128) {
      return null
    }
    throw error
  }
}

export async function resolveGitCurrentBranchRef(
  repoRoot: string,
  options: InlineChatGitCommandOptions = {}
): Promise<string | null> {
  const exec = options.gitExec ?? gitExecFileAsync
  try {
    const { stdout } = await exec(
      ['symbolic-ref', '-q', 'HEAD'],
      buildInlineChatGitExecOptions(repoRoot, options)
    )
    const ref = stdout.trim()
    return ref.startsWith('refs/heads/') ? ref : null
  } catch (error) {
    if (isFatalGitTransportError(error, options.signal)) {
      throw error
    }
    const exitCode = readGitExitCode(error)
    if (exitCode === 1 || exitCode === 128) {
      return null
    }
    throw error
  }
}

export type ReadDiskFileTextOptions = {
  wslDistro?: string
  platform?: NodeJS.Platform
}

export function resolveHostDiskFilePath(
  repoRoot: string,
  anchorFilePath: string,
  options: ReadDiskFileTextOptions = {}
): string {
  const normalized = normalizeInlineChatRelativePath(anchorFilePath)
  const platform = options.platform ?? process.platform
  const effectiveRoot =
    platform === 'win32' && options.wslDistro && looksLikePosixAbsolutePath(repoRoot)
      ? toWindowsWslPath(repoRoot, options.wslDistro)
      : repoRoot
  const segments = normalized.split('/')
  return isWindowsAbsolutePathLike(effectiveRoot)
    ? win32.join(effectiveRoot, ...segments)
    : posix.join(effectiveRoot, ...segments)
}

export async function readDiskFileText(
  repoRoot: string,
  anchorFilePath: string,
  options: ReadDiskFileTextOptions = {}
): Promise<InlineChatTextReadResult> {
  const absolutePath = resolveHostDiskFilePath(repoRoot, anchorFilePath, options)
  try {
    const fileStats = await stat(absolutePath)
    if (!fileStats.isFile()) {
      return { kind: 'missing' }
    }
    if (fileStats.size > MAX_GIT_SHOW_BYTES) {
      return { kind: 'lossy-or-binary', fallbackText: '', invalidUtf8: true }
    }
    const buffer = await readFile(absolutePath)
    return decodeLosslessUtf8Buffer(buffer)
  } catch (error) {
    const code = readErrnoCode(error)
    if (code && MISSING_FS_CODES.has(code)) {
      return { kind: 'missing' }
    }
    throw error
  }
}
