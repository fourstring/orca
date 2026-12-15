import { stat } from 'node:fs/promises'
import { posix, win32 } from 'node:path'
import {
  isPathInsideOrEqual,
  isWindowsAbsolutePathLike
} from '../../shared/file-access/cross-platform-path'
import { isWslUncPath } from '../../shared/file-access/wsl-paths'
import { UNTRANSLATED_GIT_OUTPUT_ENV } from '../../shared/git/commands/git-output-locale'
import type { GitExecOptions } from '../git/command-runner/git-exec-options'
import type { LocalGitExecOptions } from '../git/refs/resolution/repo-default-base-ref'
import { isAbortError, isMissingDirectoryError } from './inline-chat-git-error-classification'
import {
  computeAnchorFilePath,
  hasLocalDotGitMarker,
  stepProbeTargetUp,
  type ResolvedProbeTarget
} from './inline-chat-probe-target'
import {
  normalizeInlineChatIdentityPath,
  normalizeInlineChatLexicalPath
} from './inline-chat-repo-identity-paths'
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

export type CachedInlineChatGitIdentity = {
  kind: 'git'
  repoCommonDirKey: string
  repoRoot: string
  normalizedRepoRoot: string
  gitCommonDir: string
  remoteKeys: string[]
  trunkRef: string | null
  wslDistro?: string
  watchedStamps: GitMetadataFileStamp[]
  hadDotGitMarker: boolean
  scopeRoot: string
  aliasPaths: string[]
}

export type CachedInlineChatFolderIdentity = {
  kind: 'folder'
  repoCommonDirKey: string
  repoRoot: string
  normalizedRepoRoot: string
  scopeRoot: string
  aliasPaths: string[]
}

export type CachedInlineChatIdentityEntry =
  | CachedInlineChatGitIdentity
  | CachedInlineChatFolderIdentity

export type InlineChatRepoCacheQuery = {
  workspaceRoot: string
  probeDir: string
  runtimeKey: string
  workspaceKind: 'git' | 'folder' | undefined
  worktreeBaseRef: string
  platform: NodeJS.Platform
}

export type InlineChatRepoCacheKeyMeta = Omit<
  InlineChatRepoCacheQuery,
  'workspaceRoot' | 'probeDir'
>

export type MaterializedInlineChatIdentity =
  | {
      kind: 'git'
      repoCommonDirKey: string
      repoRoot: string
      gitCommonDir: string
      remoteKeys: string[]
      trunkRef: string | null
      anchorFilePath: string | null
      wslDistro?: string
    }
  | {
      kind: 'folder'
      repoCommonDirKey: string
      repoRoot: string
      remoteKeys: []
      trunkRef: null
      anchorFilePath: string | null
    }

const MAX_ALIAS_PATHS_PER_ENTRY = 16

export async function buildInlineChatRepoCacheKey(
  meta: InlineChatRepoCacheKeyMeta,
  scopeDir: string
): Promise<string> {
  const normalizedDir = await normalizeInlineChatIdentityPath(scopeDir, { platform: meta.platform })
  return `${meta.runtimeKey}\0${meta.workspaceKind ?? 'auto'}\0${meta.worktreeBaseRef}\0${normalizedDir}`
}

export async function isInlineChatRepoCacheEntryFresh(
  entry: CachedInlineChatIdentityEntry
): Promise<boolean> {
  if (entry.kind === 'folder') {
    return !(await hasLocalDotGitMarker(entry.scopeRoot))
  }
  return areGitMetadataStampsFresh(entry.watchedStamps)
}

export function recordInlineChatRepoCacheAliasPath(
  entry: CachedInlineChatIdentityEntry,
  workspaceRoot: string,
  platform: NodeJS.Platform
): void {
  const candidates = [workspaceRoot]
  if (!isWslUncPath(workspaceRoot)) {
    const lexical = normalizeInlineChatLexicalPath(workspaceRoot, { platform })
    if (lexical !== workspaceRoot) {
      candidates.push(lexical)
    }
  }
  for (const candidate of candidates) {
    if (
      entry.aliasPaths.length < MAX_ALIAS_PATHS_PER_ENTRY &&
      !entry.aliasPaths.includes(candidate)
    ) {
      entry.aliasPaths.push(candidate)
    }
  }
}

export function repoIdentityPathsOverlap(left: string, right: string): boolean {
  return isPathInsideOrEqual(left, right) || isPathInsideOrEqual(right, left)
}

export async function materializeCachedIdentity(
  cached: CachedInlineChatIdentityEntry,
  probeTarget: ResolvedProbeTarget,
  workspaceRoot: string,
  platform: NodeJS.Platform
): Promise<MaterializedInlineChatIdentity> {
  if (cached.kind === 'folder') {
    return {
      kind: 'folder',
      repoCommonDirKey: cached.repoCommonDirKey,
      repoRoot: cached.repoRoot,
      remoteKeys: [],
      trunkRef: null,
      anchorFilePath: await computeAnchorFilePath(probeTarget, workspaceRoot, { platform })
    }
  }
  return {
    kind: 'git',
    repoCommonDirKey: cached.repoCommonDirKey,
    repoRoot: cached.repoRoot,
    gitCommonDir: cached.gitCommonDir,
    remoteKeys: cached.remoteKeys,
    trunkRef: cached.trunkRef,
    anchorFilePath: await computeAnchorFilePath(probeTarget, cached.repoRoot, { platform }),
    ...(cached.wslDistro ? { wslDistro: cached.wslDistro } : {})
  }
}
