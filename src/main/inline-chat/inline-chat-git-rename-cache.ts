import { isPathInsideOrEqual } from '../../shared/file-access/cross-platform-path'
import { isWslUncPath } from '../../shared/file-access/wsl-paths'
import type {
  GitPathRenamePair,
  Pass1BirthInfo,
  Pass1RenameStep
} from './inline-chat-git-rename-parsing'
import { normalizeInlineChatIdentityPath } from './inline-chat-repo-identity-paths'

export type CachedPass1History = {
  historicalPaths: readonly string[]
  renameSteps: readonly Pass1RenameStep[]
  birth: Pass1BirthInfo | null
  renameLimitExceeded: boolean
}

export type Pass2ParentRenamesEdge = {
  parentSha: string
  renames: readonly GitPathRenamePair[]
}

export type Pass2CommitRenamesNode = {
  commitSha: string
  parentEdges: readonly Pass2ParentRenamesEdge[]
}

export type CachedPass2CommitWindow = {
  nodes: readonly Pass2CommitRenamesNode[]
  renameLimitExceeded: boolean
}

export type CachedRenamePairList = {
  renames: readonly GitPathRenamePair[]
  renameLimitExceeded: boolean
}

export type CachedLatestAddCommit = {
  commitSha: string
  firstParentSha: string | null
  isRoot: boolean
}

export type CachedDeleteCommit = {
  commitSha: string
}

type ScopedEntry<T> = {
  repoScopeKey: string
  value: T
  immutable: boolean
}

type TimeoutCooldownEntry = {
  repoScopeKey: string
  expiresAtMs: number
}

const PASS1_HISTORY_CACHE_MAX = 256
const PASS2_WINDOW_CACHE_MAX = 128
const PASS2_PAIR_DIFF_CACHE_MAX = 512
const LATEST_ADD_COMMIT_CACHE_MAX = 512
const LATEST_DELETE_COMMIT_CACHE_MAX = 512
const COMMIT_RENAMES_CACHE_MAX = 512
const TIMEOUT_COOLDOWN_CACHE_MAX = 512

class BoundedRenameLruCache<T> {
  private readonly entries = new Map<string, ScopedEntry<T>>()

  constructor(
    readonly namespace: string,
    private readonly maxEntries: number
  ) {}

  get(key: string): { hit: true; value: T } | { hit: false } {
    const existing = this.entries.get(key)
    if (!existing) {
      return { hit: false }
    }
    this.entries.delete(key)
    this.entries.set(key, existing)
    return { hit: true, value: existing.value }
  }

  set(key: string, repoScopeKey: string, value: T, immutable = false): void {
    this.entries.delete(key)
    this.entries.set(key, { repoScopeKey, value, immutable })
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

  deleteMutableByRepoScopeKeys(scopeKeys: ReadonlySet<string>): void {
    if (scopeKeys.size === 0) {
      return
    }
    for (const [key, entry] of this.entries) {
      if (!entry.immutable && scopeKeys.has(entry.repoScopeKey)) {
        this.entries.delete(key)
      }
    }
  }

  deleteAllMutable(): void {
    for (const [key, entry] of this.entries) {
      if (!entry.immutable) {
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

/** Bounded per-repo LRU caches for Pass 1, Pass 2 windows/diffs, and recreated-filename queries. */
export class InlineChatGitRenameCacheStore {
  readonly pass1History = new BoundedRenameLruCache<CachedPass1History>(
    'pass1',
    PASS1_HISTORY_CACHE_MAX
  )
  readonly pass2CommitWindows = new BoundedRenameLruCache<CachedPass2CommitWindow>(
    'pass2-window',
    PASS2_WINDOW_CACHE_MAX
  )
  readonly pass2PairDiffs = new BoundedRenameLruCache<CachedRenamePairList>(
    'pass2-pair',
    PASS2_PAIR_DIFF_CACHE_MAX
  )
  readonly latestAddCommits = new BoundedRenameLruCache<CachedLatestAddCommit | null>(
    'latest-add',
    LATEST_ADD_COMMIT_CACHE_MAX
  )
  readonly latestDeleteCommits = new BoundedRenameLruCache<CachedDeleteCommit | null>(
    'latest-delete',
    LATEST_DELETE_COMMIT_CACHE_MAX
  )
  readonly commitRenames = new BoundedRenameLruCache<CachedRenamePairList>(
    'commit-renames',
    COMMIT_RENAMES_CACHE_MAX
  )

  private readonly timeoutCooldowns = new Map<string, TimeoutCooldownEntry>()
  private readonly scopeKeyToPaths = new Map<string, Set<string>>()
  private generation = 0

  getGeneration(): number {
    return this.generation
  }

  isTimeoutCooldownActive(key: string, nowMs: number): boolean {
    const entry = this.timeoutCooldowns.get(key)
    if (!entry) {
      return false
    }
    if (entry.expiresAtMs <= nowMs) {
      this.timeoutCooldowns.delete(key)
      return false
    }
    this.timeoutCooldowns.delete(key)
    this.timeoutCooldowns.set(key, entry)
    return true
  }

  recordTimeoutCooldown(key: string, repoScopeKey: string, ttlMs: number, nowMs: number): void {
    if (ttlMs <= 0) {
      return
    }
    this.timeoutCooldowns.delete(key)
    this.timeoutCooldowns.set(key, { repoScopeKey, expiresAtMs: nowMs + ttlMs })
    while (this.timeoutCooldowns.size > TIMEOUT_COOLDOWN_CACHE_MAX) {
      const oldest = this.timeoutCooldowns.keys().next()
      if (oldest.done) {
        break
      }
      this.timeoutCooldowns.delete(oldest.value)
    }
  }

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

  invalidate(
    worktreePaths?: readonly string[] | null,
    options: { clearImmutable?: boolean } = {}
  ): void {
    this.generation += 1
    if (options.clearImmutable) {
      this.pass1History.clear()
      this.pass2CommitWindows.clear()
      this.pass2PairDiffs.clear()
      this.latestAddCommits.clear()
      this.latestDeleteCommits.clear()
      this.commitRenames.clear()
      this.timeoutCooldowns.clear()
      this.scopeKeyToPaths.clear()
      return
    }
    if (!worktreePaths) {
      this.clearAllMutable()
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
    if (hasUnmatchedPath) {
      this.clearAllMutable()
      return
    }
    this.pass1History.deleteMutableByRepoScopeKeys(matchedScopes)
    this.pass2CommitWindows.deleteMutableByRepoScopeKeys(matchedScopes)
    this.pass2PairDiffs.deleteMutableByRepoScopeKeys(matchedScopes)
    this.latestAddCommits.deleteMutableByRepoScopeKeys(matchedScopes)
    this.latestDeleteCommits.deleteMutableByRepoScopeKeys(matchedScopes)
    this.commitRenames.deleteMutableByRepoScopeKeys(matchedScopes)
    for (const [key, entry] of this.timeoutCooldowns) {
      if (matchedScopes.has(entry.repoScopeKey)) {
        this.timeoutCooldowns.delete(key)
      }
    }
  }

  private clearAllMutable(): void {
    this.pass1History.deleteAllMutable()
    this.pass2CommitWindows.deleteAllMutable()
    this.pass2PairDiffs.deleteAllMutable()
    this.latestAddCommits.deleteAllMutable()
    this.latestDeleteCommits.deleteAllMutable()
    this.commitRenames.deleteAllMutable()
    this.timeoutCooldowns.clear()
  }
}
