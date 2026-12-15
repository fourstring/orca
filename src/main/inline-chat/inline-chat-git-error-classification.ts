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
  const code = 'code' in error ? error.code : undefined
  const timedOut = 'timedOut' in error ? error.timedOut : undefined
  const errSignal = 'signal' in error ? error.signal : undefined
  const killed = 'killed' in error ? error.killed : undefined
  if (code === 'ETIMEDOUT' || timedOut === true) {
    return true
  }
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || errSignal === 'SIGKILL') {
    return false
  }
  return killed === true && !signal?.aborted
}

export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (isGitTimeoutError(error, signal)) {
    return false
  }
  return Boolean(signal?.aborted) || (error instanceof Error && error.name === 'AbortError')
}

export function createInlineChatAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error && signal.reason.name === 'AbortError') {
    return signal.reason
  }
  const message =
    signal?.reason instanceof Error
      ? signal.reason.message
      : typeof signal?.reason === 'string' && signal.reason.length > 0
        ? signal.reason
        : 'Inline chat operation aborted'
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

export function throwIfInlineChatAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createInlineChatAbortError(signal)
  }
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
  if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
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
