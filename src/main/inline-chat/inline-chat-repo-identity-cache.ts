import { statSync } from 'node:fs'
import { posix, win32 } from 'node:path'
import {
  isPathInsideOrEqual,
  isWindowsAbsolutePathLike
} from '../../shared/file-access/cross-platform-path'
import { isWslUncPath } from '../../shared/file-access/wsl-paths'
import {
  computeAnchorFilePath,
  hasLocalDotGitMarker,
  isLocalSymlinkBoundary,
  listAncestorDirsUpTo,
  type ResolvedProbeTarget
} from './inline-chat-probe-target'
import { normalizeInlineChatIdentityPath } from './inline-chat-repo-identity-paths'
import { DEFAULT_TRUNK_CANDIDATE_REFS } from './inline-chat-trunk-ref'

export type GitMetadataFileStamp = {
  path: string
  mtimeMs: number | null
  size: number | null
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
}

export type CachedInlineChatFolderIdentity = {
  kind: 'folder'
  repoCommonDirKey: string
  repoRoot: string
  normalizedRepoRoot: string
  scopeRoot: string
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

const CACHE_MAX_ENTRIES = 512

function readFileStamp(filePath: string): { mtimeMs: number | null; size: number | null } {
  try {
    const stats = statSync(filePath, { throwIfNoEntry: false })
    return stats ? { mtimeMs: stats.mtimeMs, size: stats.size } : { mtimeMs: null, size: null }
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
export function snapshotGitMetadataStamps(
  hostCommonDir: string,
  configuredBaseRefs: readonly string[],
  resolvedTrunkRef: string | null
): GitMetadataFileStamp[] {
  if (isWslUncPath(hostCommonDir)) {
    return []
  }
  try {
    if (!statSync(hostCommonDir, { throwIfNoEntry: false })?.isDirectory()) {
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
  const stamps: GitMetadataFileStamp[] = []
  for (const relPath of relativePaths) {
    const fullPath = joinCommonDirPath(hostCommonDir, relPath)
    const stamp = readFileStamp(fullPath)
    stamps.push({ path: fullPath, mtimeMs: stamp.mtimeMs, size: stamp.size })
  }
  return stamps
}

function buildCacheKey(
  runtimeKey: string,
  workspaceKind: 'git' | 'folder' | undefined,
  worktreeBaseRef: string,
  scopeDir: string,
  platform: NodeJS.Platform
): string {
  const normalizedDir = normalizeInlineChatIdentityPath(scopeDir, { platform })
  return `${runtimeKey}\0${workspaceKind ?? 'auto'}\0${worktreeBaseRef}\0${normalizedDir}`
}

function isEntryFresh(entry: CachedInlineChatIdentityEntry): boolean {
  if (entry.kind === 'folder') {
    return !hasLocalDotGitMarker(entry.scopeRoot)
  }
  return entry.watchedStamps.every((expected) => {
    const current = readFileStamp(expected.path)
    return current.mtimeMs === expected.mtimeMs && current.size === expected.size
  })
}

function pathsOverlap(left: string, right: string): boolean {
  return isPathInsideOrEqual(left, right) || isPathInsideOrEqual(right, left)
}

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

export function materializeCachedIdentity(
  cached: CachedInlineChatIdentityEntry,
  probeTarget: ResolvedProbeTarget,
  workspaceRoot: string,
  platform: NodeJS.Platform
): MaterializedInlineChatIdentity {
  if (cached.kind === 'folder') {
    return {
      kind: 'folder',
      repoCommonDirKey: cached.repoCommonDirKey,
      repoRoot: cached.repoRoot,
      remoteKeys: [],
      trunkRef: null,
      anchorFilePath: computeAnchorFilePath(probeTarget, workspaceRoot, { platform })
    }
  }
  return {
    kind: 'git',
    repoCommonDirKey: cached.repoCommonDirKey,
    repoRoot: cached.repoRoot,
    gitCommonDir: cached.gitCommonDir,
    remoteKeys: cached.remoteKeys,
    trunkRef: cached.trunkRef,
    anchorFilePath: computeAnchorFilePath(probeTarget, cached.repoRoot, { platform }),
    ...(cached.wslDistro ? { wslDistro: cached.wslDistro } : {})
  }
}

export function createInlineChatRepoIdentityCache(defaultPlatform?: NodeJS.Platform) {
  const entries = new Map<string, CachedInlineChatIdentityEntry>()

  const remember = (key: string, entry: CachedInlineChatIdentityEntry): void => {
    entries.delete(key)
    entries.set(key, entry)
    while (entries.size > CACHE_MAX_ENTRIES) {
      const oldest = entries.keys().next()
      if (oldest.done) {
        break
      }
      entries.delete(oldest.value)
    }
  }

  const lookup = (query: InlineChatRepoCacheQuery): CachedInlineChatIdentityEntry | null => {
    if (isWslUncPath(query.workspaceRoot)) {
      const key = buildCacheKey(
        query.runtimeKey,
        query.workspaceKind,
        query.worktreeBaseRef,
        query.probeDir,
        query.platform
      )
      const hit = entries.get(key)
      if (hit) {
        remember(key, hit)
        return hit
      }
      return null
    }
    const ancestorDirs = listAncestorDirsUpTo(query.probeDir, query.workspaceRoot)
    for (let index = 0; index < ancestorDirs.length; index += 1) {
      const dir = ancestorDirs[index]
      const hasMarker = hasLocalDotGitMarker(dir)
      const isInnerSymlink = index < ancestorDirs.length - 1 && isLocalSymlinkBoundary(dir)
      const key = buildCacheKey(
        query.runtimeKey,
        query.workspaceKind,
        query.worktreeBaseRef,
        dir,
        query.platform
      )
      const hit = entries.get(key)
      if (hasMarker) {
        if (hit && hit.kind === 'git' && isEntryFresh(hit)) {
          remember(key, hit)
          return hit
        }
        if (hit) {
          entries.delete(key)
        }
        return null
      }
      if (hit) {
        if (hit.kind === 'git' && hit.hadDotGitMarker) {
          entries.delete(key)
          if (isInnerSymlink) {
            return null
          }
          continue
        }
        if (isEntryFresh(hit)) {
          remember(key, hit)
          return hit
        }
        entries.delete(key)
      }
      if (isInnerSymlink) {
        return null
      }
    }
    return null
  }

  const store = (
    query: Omit<InlineChatRepoCacheQuery, 'workspaceRoot' | 'probeDir'>,
    scopeRoot: string,
    entry: CachedInlineChatIdentityEntry
  ): void => {
    const key = buildCacheKey(
      query.runtimeKey,
      query.workspaceKind,
      query.worktreeBaseRef,
      scopeRoot,
      query.platform
    )
    remember(key, entry)
  }

  const invalidate = (repoOrWorkspacePath?: string): void => {
    if (!repoOrWorkspacePath) {
      entries.clear()
      return
    }
    const candidates = [repoOrWorkspacePath]
    if (!isWslUncPath(repoOrWorkspacePath)) {
      const normalized = normalizeInlineChatIdentityPath(repoOrWorkspacePath, {
        platform: defaultPlatform
      })
      if (normalized !== repoOrWorkspacePath) {
        candidates.push(normalized)
      }
    }
    const affectedCommonDirs = new Set<string>()
    for (const [key, entry] of entries) {
      const entryPaths =
        entry.kind === 'git'
          ? [entry.scopeRoot, entry.repoRoot, entry.normalizedRepoRoot, entry.gitCommonDir]
          : [entry.scopeRoot, entry.repoRoot, entry.normalizedRepoRoot]
      if (
        candidates.some((target) => entryPaths.some((entryPath) => pathsOverlap(entryPath, target)))
      ) {
        entries.delete(key)
        if (entry.kind === 'git') {
          affectedCommonDirs.add(entry.gitCommonDir)
        }
      }
    }
    if (affectedCommonDirs.size === 0) {
      return
    }
    for (const [key, entry] of entries) {
      if (entry.kind === 'git' && affectedCommonDirs.has(entry.gitCommonDir)) {
        entries.delete(key)
      }
    }
  }

  return { lookup, store, invalidate }
}
