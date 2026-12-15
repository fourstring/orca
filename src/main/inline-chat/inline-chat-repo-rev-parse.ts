import { stat } from 'node:fs/promises'
import { posix, win32 } from 'node:path'
import { isWindowsAbsolutePathLike } from '../../shared/file-access/cross-platform-path'
import { isWslUncPath } from '../../shared/file-access/wsl-paths'
import { UNTRANSLATED_GIT_OUTPUT_ENV } from '../../shared/git/commands/git-output-locale'
import type { GitExecOptions } from '../git/command-runner/git-exec-options'
import type { LocalGitExecOptions } from '../git/refs/resolution/repo-default-base-ref'
import { isAbortError, isMissingDirectoryError } from './inline-chat-git-error-classification'
import { stepProbeTargetUp, type ResolvedProbeTarget } from './inline-chat-probe-target'
import { DEFAULT_TRUNK_CANDIDATE_REFS, type InlineChatGitExec } from './inline-chat-trunk-ref'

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

export type GitMetadataFileStamp = {
  path: string
  mtimeMs: number | null
  size: number | null
}

async function readFileStamp(
  filePath: string
): Promise<{ mtimeMs: number | null; size: number | null }> {
  try {
    const stats = await stat(filePath)
    return { mtimeMs: stats.mtimeMs, size: stats.size }
  } catch {
    return { mtimeMs: null, size: null }
  }
}

function joinCommonDirPath(hostCommonDir: string, relativePosixPath: string): string {
  const segments = relativePosixPath.split('/').filter(Boolean)
  return isWindowsAbsolutePathLike(hostCommonDir)
    ? win32.join(hostCommonDir, ...segments)
    : posix.join(hostCommonDir, ...segments)
}

/** Snapshot `.git/config`, `packed-refs`, and trunk ref candidate stamps for zero-subprocess freshness checks. */
export async function snapshotGitMetadataStamps(
  hostCommonDir: string,
  configuredBaseRefs: readonly string[],
  resolvedTrunkRef: string | null
): Promise<GitMetadataFileStamp[]> {
  if (isWslUncPath(hostCommonDir)) {
    return []
  }
  try {
    if (!(await stat(hostCommonDir)).isDirectory()) {
      return []
    }
  } catch {
    return []
  }
  const relativePaths = new Set<string>([
    'config',
    'packed-refs',
    ...DEFAULT_TRUNK_CANDIDATE_REFS,
    ...configuredBaseRefs
  ])
  if (resolvedTrunkRef) {
    relativePaths.add(resolvedTrunkRef)
  }
  return Promise.all(
    [...relativePaths].map(async (relPath) => {
      const fullPath = joinCommonDirPath(hostCommonDir, relPath)
      const stamp = await readFileStamp(fullPath)
      return { path: fullPath, mtimeMs: stamp.mtimeMs, size: stamp.size }
    })
  )
}

export async function areGitMetadataStampsFresh(
  watchedStamps: readonly GitMetadataFileStamp[]
): Promise<boolean> {
  const checks = await Promise.all(
    watchedStamps.map(async (expected) => {
      const current = await readFileStamp(expected.path)
      return current.mtimeMs === expected.mtimeMs && current.size === expected.size
    })
  )
  return checks.every(Boolean)
}
