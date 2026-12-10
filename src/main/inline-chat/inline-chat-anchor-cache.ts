import { isPathInsideOrEqual } from '../../shared/file-access/cross-platform-path'
import { isWslUncPath } from '../../shared/file-access/wsl-paths'
import type { ParsedUnifiedZeroDiff } from '../../shared/inline-chat/git-hunk-line-mapper'
import { normalizeInlineChatIdentityPath } from './inline-chat-repo-identity-paths'

export type InlineChatCommitMetadata = {
  sha: string
  subject: string
  timestamp: number
}

type ScopedEntry<T> = {
  repoScopeKey: string
  value: T
}

const ANCESTOR_CACHE_MAX = 4096
const BLOB_DIFF_CACHE_MAX = 1024
const COMMIT_META_CACHE_MAX = 1024

class BoundedScopedLruCache<T> {
  private readonly entries = new Map<string, ScopedEntry<T>>()

  constructor(private readonly maxEntries: number) {}

  get(key: string): { hit: true; value: T } | { hit: false } {
    const existing = this.entries.get(key)
    if (!existing) {
      return { hit: false }
    }
    this.entries.delete(key)
    this.entries.set(key, existing)
    return { hit: true, value: existing.value }
  }

  set(key: string, repoScopeKey: string, value: T): void {
    this.entries.delete(key)
    this.entries.set(key, { repoScopeKey, value })
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next()
      if (oldest.done) {
        break
      }
      this.entries.delete(oldest.value)
    }
  }

  clear(): void {
    this.entries.clear()
  }

  deleteByRepoScopeKeys(scopeKeys: ReadonlySet<string>): void {
    if (scopeKeys.size === 0) {
      return
    }
    for (const [key, entry] of this.entries) {
      if (scopeKeys.has(entry.repoScopeKey)) {
        this.entries.delete(key)
      }
    }
  }

  deleteWhere(predicate: (value: T) => boolean): void {
    for (const [key, entry] of this.entries) {
      if (predicate(entry.value)) {
        this.entries.delete(key)
      }
    }
  }
}

function pathsOverlap(left: string, right: string): boolean {
  return isPathInsideOrEqual(left, right) || isPathInsideOrEqual(right, left)
}

function buildPathCandidates(rawPath: string): string[] {
  const candidates = [rawPath]
  if (!isWslUncPath(rawPath)) {
    const normalized = normalizeInlineChatIdentityPath(rawPath)
    if (normalized !== rawPath) {
      candidates.push(normalized)
    }
  }
  return candidates
}

export class InlineChatAnchorResolverCacheStore {
  readonly ancestors = new BoundedScopedLruCache<boolean>(ANCESTOR_CACHE_MAX)
  readonly blobDiffs = new BoundedScopedLruCache<ParsedUnifiedZeroDiff>(BLOB_DIFF_CACHE_MAX)
  readonly commitMetadata = new BoundedScopedLruCache<InlineChatCommitMetadata | null>(
    COMMIT_META_CACHE_MAX
  )
  private readonly scopeKeyToPaths = new Map<string, Set<string>>()

  registerRepoScopePath(repoScopeKey: string, repoRoot: string, gitCommonDir?: string): void {
    let paths = this.scopeKeyToPaths.get(repoScopeKey)
    if (paths && paths.has(repoRoot) && (!gitCommonDir || paths.has(gitCommonDir))) {
      return
    }
    if (!paths) {
      paths = new Set<string>()
      this.scopeKeyToPaths.set(repoScopeKey, paths)
    }
    if (!paths.has(repoRoot)) {
      for (const candidate of buildPathCandidates(repoRoot)) {
        paths.add(candidate)
      }
    }
    if (gitCommonDir && !paths.has(gitCommonDir)) {
      for (const candidate of buildPathCandidates(gitCommonDir)) {
        paths.add(candidate)
      }
    }
  }

  invalidate(worktreePaths?: readonly string[] | null): void {
    if (!worktreePaths) {
      this.ancestors.clear()
      this.blobDiffs.clear()
      this.commitMetadata.clear()
      this.scopeKeyToPaths.clear()
      return
    }
    const matchedScopes = new Set<string>()
    let hasUnmatchedPath = false
    for (const worktreePath of worktreePaths) {
      const targetCandidates = buildPathCandidates(worktreePath)
      let matchedThisPath = false
      for (const [scopeKey, trackedPaths] of this.scopeKeyToPaths) {
        const overlaps = targetCandidates.some((target) => {
          for (const tracked of trackedPaths) {
            if (pathsOverlap(tracked, target)) {
              return true
            }
          }
          return false
        })
        if (overlaps) {
          matchedScopes.add(scopeKey)
          matchedThisPath = true
        }
      }
      if (!matchedThisPath) {
        hasUnmatchedPath = true
      }
    }
    this.ancestors.deleteByRepoScopeKeys(matchedScopes)
    this.blobDiffs.deleteByRepoScopeKeys(matchedScopes)
    this.commitMetadata.deleteByRepoScopeKeys(matchedScopes)
    for (const scopeKey of matchedScopes) {
      this.scopeKeyToPaths.delete(scopeKey)
    }
    if (hasUnmatchedPath) {
      // An untracked linked worktree may have fetched new commits; clear negative entries globally.
      this.ancestors.deleteWhere((isAncestor) => !isAncestor)
      this.commitMetadata.deleteWhere((meta) => meta === null)
    }
  }
}

export type InlineChatAnchorCacheInvalidationListener = (
  worktreePaths?: readonly string[] | null
) => void

export const defaultAnchorResolverCacheStore = new InlineChatAnchorResolverCacheStore()

const cacheInvalidationListeners = new Set<InlineChatAnchorCacheInvalidationListener>()

export function registerInlineChatAnchorCacheInvalidationListener(
  listener: InlineChatAnchorCacheInvalidationListener
): () => void {
  cacheInvalidationListeners.add(listener)
  return () => {
    cacheInvalidationListeners.delete(listener)
  }
}

export function invalidateInlineChatAnchorResolverCaches(
  worktreePaths?: readonly string[] | null
): void {
  defaultAnchorResolverCacheStore.invalidate(worktreePaths)
  for (const listener of cacheInvalidationListeners) {
    listener(worktreePaths)
  }
}
