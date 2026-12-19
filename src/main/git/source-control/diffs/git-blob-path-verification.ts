import { isMissingGitBlobPath } from '../../../../shared/git/diff/git-blob-absence'
import { readGitCommandFailureStderr } from '../../../../shared/git/commands/git-command-failure-text'
import {
  type GitRuntimeOptions,
  gitReadOptionsForWorktree
} from '../../command-runner/git-runtime-options'
import { gitExecFileAsyncBuffer } from '../../command-runner/git-exec-file'
import type { GitBufferExecOptions } from '../../command-runner/git-exec-options'
import { MAX_GIT_SHOW_BYTES } from '../git-show-max-bytes'
import { literalPathspec } from '../git-pathspec'

export async function readStageZeroOid(
  gitPath: string,
  options: GitBufferExecOptions,
  exec: (
    args: string[],
    options: GitBufferExecOptions
  ) => Promise<{ stdout: Buffer }> = gitExecFileAsyncBuffer
): Promise<string | null | undefined> {
  const { stdout } = await exec(
    ['ls-files', '--stage', '-z', '--', literalPathspec(gitPath, options.cwd, options)],
    { ...options, maxBuffer: MAX_GIT_SHOW_BYTES }
  )
  if (!stdout.length) {
    return null
  }
  const record = /^\d+ ([0-9a-f]{40}|[0-9a-f]{64}) 0\t([^\0]+)\0$/.exec(stdout.toString('utf8'))
  return record && record[2] === gitPath && stdout.equals(Buffer.from(record[0]))
    ? record[1]
    : undefined
}

export async function verifyMissingBlobPath(
  error: unknown,
  worktreePath: string,
  gitPath: string,
  options: GitRuntimeOptions,
  rev?: string
): Promise<boolean> {
  if (isMissingGitBlobPath(error, gitPath, rev)) {
    return true
  }
  if (
    typeof error !== 'object' ||
    error === null ||
    !('code' in error) ||
    error.code !== 128 ||
    readGitCommandFailureStderr(error)?.replace(/\r?\n$/, '') !==
      `fatal: Not a valid object name ${rev ?? ''}:${gitPath}` ||
    options.signal?.aborted
  ) {
    return false
  }
  // Older cat-file omits path diagnostics; only an empty successful listing proves absence.
  return (await listPathEntry(worktreePath, rev, gitPath, options))?.length === 0
}

/** The index entry (no `rev`) or tree entry at `gitPath`; undefined when Git could not list it. */
export async function listPathEntry(
  worktreePath: string,
  rev: string | undefined,
  gitPath: string,
  options: GitRuntimeOptions,
  env?: NodeJS.ProcessEnv
): Promise<Buffer | undefined> {
  if (rev?.startsWith('-')) {
    return undefined
  }
  const pathspec = literalPathspec(gitPath, worktreePath, options)
  try {
    const { stdout } = await gitExecFileAsyncBuffer(
      rev === undefined
        ? ['ls-files', '--stage', '-z', '--', pathspec]
        : ['ls-tree', '-z', rev, '--', pathspec],
      { ...gitReadOptionsForWorktree(worktreePath, options), env, maxBuffer: MAX_GIT_SHOW_BYTES }
    )
    return stdout
  } catch {
    return undefined
  }
}
