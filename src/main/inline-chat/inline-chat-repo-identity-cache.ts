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
  listAncestorDirsUpTo,
  type ResolvedProbeTarget
} from './inline-chat-probe-target'
import { normalizeInlineChatIdentityPath } from './inline-chat-repo-identity-paths'

export type CachedInlineChatGitIdentity = {
  kind: 'git'
  repoCommonDirKey: string
  repoRoot: string
  execRepoRoot: string
  gitCommonDir: string
  remoteKeys: string[]
  trunkRef: string | null
  wslDistro?: string
  configPath: string | null
  configMtimeMs: number | null
  configSize: number | null
  scopeRoot: string
}

export type CachedInlineChatFolderIdentity = {
  kind: 'folder'
  repoCommonDirKey: string
  repoRoot: string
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

function readGitConfigStamp(configPath: string | null): {
  mtimeMs: number | null
  size: number | null
} {
  if (!configPath || isWslUncPath(configPath)) {
    return { mtimeMs: null, size: null }
  }
  try {
    const stats = statSync(configPath, { throwIfNoEntry: false })
    return stats ? { mtimeMs: stats.mtimeMs, size: stats.size } : { mtimeMs: null, size: null }
  } catch {
    return { mtimeMs: null, size: null }
  }
}

export function buildGitConfigFilePath(hostCommonDir: string): string | null {
  if (isWslUncPath(hostCommonDir)) {
    return null
  }
  return isWindowsAbsolutePathLike(hostCommonDir)
    ? win32.join(hostCommonDir, 'config')
    : posix.join(hostCommonDir, 'config')
}

export function snapshotGitConfigStamp(hostCommonDir: string): {
  configPath: string | null
  configMtimeMs: number | null
  configSize: number | null
} {
  const configPath = buildGitConfigFilePath(hostCommonDir)
  const stamp = readGitConfigStamp(configPath)
  return {
    configPath,
    configMtimeMs: stamp.mtimeMs,
    configSize: stamp.size
  }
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
  if (!entry.configPath) {
    return true
  }
  const stamp = readGitConfigStamp(entry.configPath)
  return stamp.mtimeMs === entry.configMtimeMs && stamp.size === entry.configSize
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
    anchorFilePath: computeAnchorFilePath(probeTarget, cached.execRepoRoot, { platform }),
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
    for (const dir of listAncestorDirsUpTo(query.probeDir, query.workspaceRoot)) {
      const hasMarker = hasLocalDotGitMarker(dir)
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
        if (isEntryFresh(hit)) {
          remember(key, hit)
          return hit
        }
        entries.delete(key)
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
    for (const [key, entry] of entries) {
      const entryPaths =
        entry.kind === 'git'
          ? [entry.scopeRoot, entry.repoRoot, entry.execRepoRoot, entry.gitCommonDir]
          : [entry.scopeRoot, entry.repoRoot]
      if (
        candidates.some((target) => entryPaths.some((entryPath) => pathsOverlap(entryPath, target)))
      ) {
        entries.delete(key)
      }
    }
  }

  return { lookup, store, invalidate }
}
