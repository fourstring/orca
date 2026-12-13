import { isPathInsideOrEqual } from '../../shared/file-access/cross-platform-path'
import { isWslUncPath } from '../../shared/file-access/wsl-paths'
import {
  areGitMetadataStampsFresh,
  type GitMetadataFileStamp
} from './inline-chat-git-metadata-stamps'
import {
  computeAnchorFilePath,
  hasLocalDotGitMarker,
  isLocalSymlinkBoundary,
  listAncestorDirsUpTo,
  type ResolvedProbeTarget
} from './inline-chat-probe-target'
import {
  normalizeInlineChatIdentityPath,
  normalizeInlineChatLexicalPath
} from './inline-chat-repo-identity-paths'

export {
  snapshotGitMetadataStamps,
  type GitMetadataFileStamp
} from './inline-chat-git-metadata-stamps'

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

const CACHE_MAX_ENTRIES = 512
const MAX_ALIAS_PATHS_PER_ENTRY = 16

type InlineChatRepoCacheKeyMeta = Omit<InlineChatRepoCacheQuery, 'workspaceRoot' | 'probeDir'>

async function buildCacheKey(meta: InlineChatRepoCacheKeyMeta, scopeDir: string): Promise<string> {
  const normalizedDir = await normalizeInlineChatIdentityPath(scopeDir, { platform: meta.platform })
  return `${meta.runtimeKey}\0${meta.workspaceKind ?? 'auto'}\0${meta.worktreeBaseRef}\0${normalizedDir}`
}

async function isEntryFresh(entry: CachedInlineChatIdentityEntry): Promise<boolean> {
  if (entry.kind === 'folder') {
    return !(await hasLocalDotGitMarker(entry.scopeRoot))
  }
  return areGitMetadataStampsFresh(entry.watchedStamps)
}

function recordEntryAliasPath(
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

export function createInlineChatRepoIdentityCache(defaultPlatform?: NodeJS.Platform) {
  const entries = new Map<string, CachedInlineChatIdentityEntry>()
  let cacheGeneration = 0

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

  const lookup = async (
    query: InlineChatRepoCacheQuery
  ): Promise<CachedInlineChatIdentityEntry | null> => {
    const lookupGen = cacheGeneration
    const touchIfCurrent = (key: string, hit: CachedInlineChatIdentityEntry): void => {
      if (lookupGen === cacheGeneration && entries.get(key) === hit) {
        recordEntryAliasPath(hit, query.workspaceRoot, query.platform)
        remember(key, hit)
      }
    }
    if (isWslUncPath(query.workspaceRoot)) {
      const key = await buildCacheKey(query, query.probeDir)
      const hit = entries.get(key)
      if (!hit) {
        return null
      }
      if (
        hit.kind === 'folder' &&
        hit.normalizedRepoRoot !==
          (await normalizeInlineChatIdentityPath(query.workspaceRoot, { platform: query.platform }))
      ) {
        return null
      }
      touchIfCurrent(key, hit)
      return hit
    }
    const ancestorDirs = listAncestorDirsUpTo(query.probeDir, query.workspaceRoot)
    for (let index = 0; index < ancestorDirs.length; index += 1) {
      const dir = ancestorDirs[index]
      const [hasMarker, isInnerSymlink, key] = await Promise.all([
        hasLocalDotGitMarker(dir),
        index < ancestorDirs.length - 1 ? isLocalSymlinkBoundary(dir) : Promise.resolve(false),
        buildCacheKey(query, dir)
      ])
      const hit = entries.get(key)
      if (hasMarker) {
        if (hit && hit.kind === 'git' && (await isEntryFresh(hit))) {
          touchIfCurrent(key, hit)
          return hit
        }
        if (hit) {
          entries.delete(key)
        }
        return null
      }
      if (hit) {
        // A nested subdir's own folder entry belongs to that subdir workspace, not an ancestor workspace.
        if (hit.kind === 'folder' && index < ancestorDirs.length - 1) {
          if (isInnerSymlink) {
            return null
          }
          continue
        }
        if (hit.kind === 'git' && hit.hadDotGitMarker) {
          entries.delete(key)
          if (isInnerSymlink) {
            return null
          }
          continue
        }
        if (await isEntryFresh(hit)) {
          touchIfCurrent(key, hit)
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

  const store = async (
    query: InlineChatRepoCacheKeyMeta,
    scopeRoot: string,
    entry: CachedInlineChatIdentityEntry,
    canCommit?: () => boolean
  ): Promise<void> => {
    const storeGen = cacheGeneration
    const key = await buildCacheKey(query, scopeRoot)
    if (storeGen !== cacheGeneration || (canCommit && !canCommit())) {
      return
    }
    remember(key, entry)
  }

  const invalidate = (repoOrWorkspacePath?: string): void => {
    cacheGeneration += 1
    if (!repoOrWorkspacePath) {
      entries.clear()
      return
    }
    const candidates = [repoOrWorkspacePath]
    if (!isWslUncPath(repoOrWorkspacePath)) {
      const normalized = normalizeInlineChatLexicalPath(repoOrWorkspacePath, {
        platform: defaultPlatform
      })
      if (normalized !== repoOrWorkspacePath) {
        candidates.push(normalized)
      }
    }
    const affectedCommonDirs = new Set<string>()
    for (const [key, entry] of entries) {
      const entryPaths = [
        entry.scopeRoot,
        entry.repoRoot,
        entry.normalizedRepoRoot,
        ...(entry.kind === 'git' ? [entry.gitCommonDir] : []),
        ...entry.aliasPaths
      ]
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
