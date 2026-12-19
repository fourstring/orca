import { isWslUncPath } from '../../shared/file-access/wsl-paths'
import { throwIfInlineChatAborted } from './inline-chat-git-error-classification'
import {
  hasLocalDotGitMarker,
  isLocalSymlinkBoundary,
  listAncestorDirsUpTo
} from './inline-chat-probe-target'
import {
  buildInlineChatRepoCacheKey,
  isInlineChatRepoCacheEntryFresh,
  materializeCachedIdentity,
  recordInlineChatRepoCacheAliasPath,
  repoIdentityPathsOverlap,
  type CachedInlineChatFolderIdentity,
  type CachedInlineChatGitIdentity,
  type CachedInlineChatIdentityEntry,
  type InlineChatRepoCacheKeyMeta,
  type InlineChatRepoCacheQuery,
  type MaterializedInlineChatIdentity
} from './inline-chat-repo-identity-cache-entry'
import {
  normalizeInlineChatIdentityPath,
  normalizeInlineChatLexicalPath
} from './inline-chat-repo-identity-paths'

export {
  snapshotGitMetadataStamps,
  type GitMetadataFileStamp
} from './inline-chat-repo-identity-cache-entry'
export { materializeCachedIdentity }
export type {
  CachedInlineChatFolderIdentity,
  CachedInlineChatGitIdentity,
  CachedInlineChatIdentityEntry,
  InlineChatRepoCacheQuery,
  MaterializedInlineChatIdentity
}

const CACHE_MAX_ENTRIES = 512
const MAX_LOOKUP_ATTEMPTS = 3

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
    query: InlineChatRepoCacheQuery,
    signal?: AbortSignal
  ): Promise<CachedInlineChatIdentityEntry | null> => {
    const isCurrent = (
      lookupGen: number,
      key: string,
      hit: CachedInlineChatIdentityEntry
    ): boolean => lookupGen === cacheGeneration && entries.get(key) === hit

    const touchIfCurrent = (
      lookupGen: number,
      key: string,
      hit: CachedInlineChatIdentityEntry
    ): void => {
      if (isCurrent(lookupGen, key, hit)) {
        recordInlineChatRepoCacheAliasPath(hit, query.workspaceRoot, query.platform)
        remember(key, hit)
      }
    }

    const deleteIfCurrent = (
      lookupGen: number,
      key: string,
      hit: CachedInlineChatIdentityEntry
    ): void => {
      if (isCurrent(lookupGen, key, hit)) {
        entries.delete(key)
      }
    }

    for (let attempt = 0; attempt < MAX_LOOKUP_ATTEMPTS; attempt += 1) {
      throwIfInlineChatAborted(signal)
      const lookupGen = cacheGeneration
      if (isWslUncPath(query.workspaceRoot)) {
        const key = await buildInlineChatRepoCacheKey(query, query.probeDir)
        throwIfInlineChatAborted(signal)
        if (lookupGen !== cacheGeneration) {
          continue
        }
        const hit = entries.get(key)
        if (!hit) {
          return null
        }
        if (hit.kind === 'folder') {
          const normalizedRoot = await normalizeInlineChatIdentityPath(query.workspaceRoot, {
            platform: query.platform
          })
          throwIfInlineChatAborted(signal)
          if (!isCurrent(lookupGen, key, hit)) {
            continue
          }
          if (hit.normalizedRepoRoot !== normalizedRoot) {
            return null
          }
        }
        if (!isCurrent(lookupGen, key, hit)) {
          continue
        }
        touchIfCurrent(lookupGen, key, hit)
        return hit
      }
      const ancestorDirs = listAncestorDirsUpTo(query.probeDir, query.workspaceRoot)
      let conflicted = false
      for (let index = 0; index < ancestorDirs.length; index += 1) {
        throwIfInlineChatAborted(signal)
        const dir = ancestorDirs[index]
        const [hasMarker, isInnerSymlink, key] = await Promise.all([
          hasLocalDotGitMarker(dir),
          index < ancestorDirs.length - 1 ? isLocalSymlinkBoundary(dir) : Promise.resolve(false),
          buildInlineChatRepoCacheKey(query, dir)
        ])
        throwIfInlineChatAborted(signal)
        if (lookupGen !== cacheGeneration) {
          conflicted = true
          break
        }
        const hit = entries.get(key)
        if (hasMarker) {
          if (hit && hit.kind === 'git') {
            const fresh = await isInlineChatRepoCacheEntryFresh(hit)
            throwIfInlineChatAborted(signal)
            if (!isCurrent(lookupGen, key, hit)) {
              conflicted = true
              break
            }
            if (fresh) {
              touchIfCurrent(lookupGen, key, hit)
              return hit
            }
            deleteIfCurrent(lookupGen, key, hit)
            return null
          }
          if (hit) {
            deleteIfCurrent(lookupGen, key, hit)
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
            deleteIfCurrent(lookupGen, key, hit)
            if (isInnerSymlink) {
              return null
            }
            continue
          }
          const fresh = await isInlineChatRepoCacheEntryFresh(hit)
          throwIfInlineChatAborted(signal)
          if (!isCurrent(lookupGen, key, hit)) {
            conflicted = true
            break
          }
          if (fresh) {
            touchIfCurrent(lookupGen, key, hit)
            return hit
          }
          deleteIfCurrent(lookupGen, key, hit)
        }
        if (isInnerSymlink) {
          return null
        }
      }
      if (!conflicted) {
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
    const key = await buildInlineChatRepoCacheKey(query, scopeRoot)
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
        candidates.some((target) =>
          entryPaths.some((entryPath) => repoIdentityPathsOverlap(entryPath, target))
        )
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
