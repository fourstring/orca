import { readGitCommandFailureText } from '../../shared/git/commands/git-command-failure-text'
import { GitCommandTimeoutError } from '../../shared/git/commands/git-command-timeout'
import { WslGitSkippedError } from '../git/command-runner/host-routing/local-git-runtime-route'
import { isMissingCommandBinaryError } from '../git/command-runner/process-capture/exec-error'

export type InlineChatUnavailableGitReason = 'wsl-skipped' | 'git-timeout' | 'git-error'

const CORRUPT_GIT_DIR_RE = /fatal:\s*not a git repository:\s*\S/i
const GENUINE_NOT_GIT_REPO_RE = /fatal:\s*not a git repository(?:\s*\(or any\b|\s*$|\r?\n)/im
const MISSING_DIR_TEXT_RE =
  /no such file or directory|not a directory|cannot chdir to|cannot change to|can't cd to/i

export function isWslSkippedError(error: unknown): boolean {
  return (
    error instanceof WslGitSkippedError ||
    (error instanceof Error && error.name === 'WslGitSkippedError')
  )
}

export function isGitTimeoutError(error: unknown, signal?: AbortSignal): boolean {
  if (
    error instanceof GitCommandTimeoutError ||
    (error instanceof Error && error.name === 'GitCommandTimeoutError')
  ) {
    return true
  }
  if (!error || typeof error !== 'object') {
    return false
  }
  const candidate = error as {
    code?: unknown
    killed?: unknown
    timedOut?: unknown
    signal?: unknown
  }
  if (candidate.code === 'ETIMEDOUT' || candidate.timedOut === true) {
    return true
  }
  if (candidate.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || candidate.signal === 'SIGKILL') {
    return false
  }
  return candidate.killed === true && !signal?.aborted
}

export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (isGitTimeoutError(error, signal)) {
    return false
  }
  return Boolean(signal?.aborted) || (error instanceof Error && error.name === 'AbortError')
}

export function isGenuineNotGitRepoError(error: unknown): boolean {
  const text = readGitCommandFailureText(error)
  if (CORRUPT_GIT_DIR_RE.test(text)) {
    return false
  }
  return GENUINE_NOT_GIT_REPO_RE.test(text)
}

export function isMissingDirectoryError(error: unknown): boolean {
  if (isMissingCommandBinaryError(error)) {
    return false
  }
  if (error && typeof error === 'object' && (error as { code?: unknown }).code === 'ENOENT') {
    return true
  }
  return MISSING_DIR_TEXT_RE.test(readGitCommandFailureText(error))
}

export function classifyUnavailableGitReason(
  error: unknown,
  signal?: AbortSignal
): InlineChatUnavailableGitReason {
  if (isWslSkippedError(error)) {
    return 'wsl-skipped'
  }
  if (isGitTimeoutError(error, signal)) {
    return 'git-timeout'
  }
  return 'git-error'
}
