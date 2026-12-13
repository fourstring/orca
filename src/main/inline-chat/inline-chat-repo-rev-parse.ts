import { isWslUncPath } from '../../shared/file-access/wsl-paths'
import { UNTRANSLATED_GIT_OUTPUT_ENV } from '../../shared/git/commands/git-output-locale'
import type { GitExecOptions } from '../git/command-runner/git-exec-options'
import type { LocalGitExecOptions } from '../git/refs/resolution/repo-default-base-ref'
import { isAbortError, isMissingDirectoryError } from './inline-chat-git-error-classification'
import { stepProbeTargetUp, type ResolvedProbeTarget } from './inline-chat-probe-target'
import type { InlineChatGitExec } from './inline-chat-trunk-ref'

export type InlineChatRepoProbeOptions = LocalGitExecOptions & {
  workspaceKind?: 'git' | 'folder'
  worktreeBaseRef?: string | null
  signal?: AbortSignal
  timeout?: number
}

export function buildRepoProbeGitOptions(
  cwd: string,
  options: InlineChatRepoProbeOptions,
  effectiveWslDistro?: string
): GitExecOptions {
  return {
    cwd,
    env: { ...process.env, ...UNTRANSLATED_GIT_OUTPUT_ENV, GIT_OPTIONAL_LOCKS: '0' },
    ...(effectiveWslDistro ? { wslDistro: effectiveWslDistro } : {}),
    ...(options.admissionTier ? { admissionTier: options.admissionTier } : {}),
    ...(options.canStart ? { canStart: options.canStart } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {})
  }
}

export async function probeRevParseWithWslWalkUp(
  exec: InlineChatGitExec,
  workspaceRoot: string,
  target: ResolvedProbeTarget,
  options: InlineChatRepoProbeOptions,
  effectiveWslDistro?: string
): Promise<
  | { ok: true; stdout: string; target: ResolvedProbeTarget }
  | { ok: false; error: unknown; target: ResolvedProbeTarget }
> {
  try {
    const { stdout } = await exec(
      ['rev-parse', '--show-toplevel', '--git-common-dir', '--show-prefix'],
      buildRepoProbeGitOptions(target.probeDir, options, effectiveWslDistro)
    )
    return { ok: true, stdout, target }
  } catch (error) {
    if (isAbortError(error, options.signal)) {
      throw error
    }
    if (isWslUncPath(target.probeDir) && isMissingDirectoryError(error)) {
      const parentTarget = stepProbeTargetUp(workspaceRoot, target)
      if (parentTarget) {
        return probeRevParseWithWslWalkUp(
          exec,
          workspaceRoot,
          parentTarget,
          options,
          effectiveWslDistro
        )
      }
    }
    return { ok: false, error, target }
  }
}
