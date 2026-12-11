import { isPathInsideOrEqual } from '../../shared/file-access/cross-platform-path'
import { isWslUncPath } from '../../shared/file-access/wsl-paths'
import { registerInlineChatAnchorCacheInvalidationListener } from './inline-chat-anchor-cache'
import type { InlineChatGitCommandOptions } from './inline-chat-anchor-git-exec'
import type { InlineChatAnchorRecord } from './inline-chat-database-types'
import {
  getOrLoadReflogFingerprint,
  type PromotionRunState
} from './inline-chat-uncommitted-promoter-cache'
import type { AnchorPromotionAction } from './inline-chat-uncommitted-promoter-mutations'
import { normalizeInlineChatIdentityPath } from './inline-chat-repo-identity-paths'

const MAX_KEEP_ACTIVE_CACHE_ENTRIES = 256

type KeepActiveCacheEntry = {
  repoScopeKey: string
  reflogFingerprint: string
}

const keepActiveEntries = new Map<string, KeepActiveCacheEntry>()
const scopeKeyToPaths = new Map<string, Set<string>>()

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

function pathsOverlap(left: string, right: string): boolean {
  return isPathInsideOrEqual(left, right) || isPathInsideOrEqual(right, left)
}

function registerScopePaths(repoScopeKey: string, repoRoot: string, gitCommonDir?: string): void {
  let paths = scopeKeyToPaths.get(repoScopeKey)
  if (paths && paths.has(repoRoot) && (!gitCommonDir || paths.has(gitCommonDir))) {
    return
  }
  if (!paths) {
    paths = new Set<string>()
    scopeKeyToPaths.set(repoScopeKey, paths)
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

export function shouldUsePromoterKeepActiveCache(options: InlineChatGitCommandOptions): boolean {
  return options.useCache ?? (options.gitExec === undefined && options.gitExecBuffer === undefined)
}

export function buildKeepActiveCacheKey(params: {
  repoCommonDirKey: string
  currentWorktreeKey: string
  anchorId: string
  dedupKey: string
  baseCommitSha: string | null
  headSha: string
}): string {
  return [
    params.repoCommonDirKey,
    params.currentWorktreeKey,
    params.anchorId,
    params.dedupKey,
    params.baseCommitSha ?? 'NULL',
    params.headSha
  ].join('\0')
}

export function peekKeepActiveCacheEntry(key: string): KeepActiveCacheEntry | null {
  const existing = keepActiveEntries.get(key)
  if (!existing) {
    return null
  }
  // Touch entry for LRU recency.
  keepActiveEntries.delete(key)
  keepActiveEntries.set(key, existing)
  return existing
}

export function storeKeepActiveCacheEntry(params: {
  key: string
  repoScopeKey: string
  repoRoot: string
  gitCommonDir?: string
  reflogFingerprint: string
}): void {
  registerScopePaths(params.repoScopeKey, params.repoRoot, params.gitCommonDir)
  keepActiveEntries.delete(params.key)
  keepActiveEntries.set(params.key, {
    repoScopeKey: params.repoScopeKey,
    reflogFingerprint: params.reflogFingerprint
  })
  while (keepActiveEntries.size > MAX_KEEP_ACTIVE_CACHE_ENTRIES) {
    const oldest = keepActiveEntries.keys().next()
    if (oldest.done) {
      break
    }
    keepActiveEntries.delete(oldest.value)
  }
}

/** Clear cached `keep-active` promotion outcomes globally or for overlapping worktree paths. */
export function clearUncommittedPromoterKeepActiveCache(
  worktreePaths?: readonly string[] | null
): void {
  if (!worktreePaths) {
    keepActiveEntries.clear()
    scopeKeyToPaths.clear()
    return
  }
  const matchedScopes = new Set<string>()
  let hasUnmatchedPath = false
  for (const worktreePath of worktreePaths) {
    const targetCandidates = buildPathCandidates(worktreePath)
    let matchedThisPath = false
    for (const [scopeKey, trackedPaths] of scopeKeyToPaths) {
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
    keepActiveEntries.clear()
    return
  }
  for (const [key, entry] of keepActiveEntries) {
    if (matchedScopes.has(entry.repoScopeKey)) {
      keepActiveEntries.delete(key)
    }
  }
}

/** Skip anchors with a cached `keep-active` outcome matching the current HEAD reflog fingerprint. */
export async function filterUncachedPromoterAnchors(
  state: PromotionRunState,
  eligible: readonly InlineChatAnchorRecord[],
  useKeepActiveCache: boolean
): Promise<InlineChatAnchorRecord[]> {
  if (!useKeepActiveCache) {
    return [...eligible]
  }
  const { context, headSha } = state
  const keyed = eligible.map((anchor) => {
    const key = buildKeepActiveCacheKey({
      repoCommonDirKey: context.repoIdentity.repoCommonDirKey,
      currentWorktreeKey: context.currentWorktreeKey,
      anchorId: anchor.id,
      dedupKey: anchor.dedupKey,
      baseCommitSha: anchor.baseCommitSha,
      headSha
    })
    return { anchor, cached: peekKeepActiveCacheEntry(key) }
  })
  if (!keyed.some((entry) => entry.cached !== null)) {
    return [...eligible]
  }
  const reflogFingerprint = await getOrLoadReflogFingerprint(state)
  return keyed
    .filter(
      (entry) => entry.cached === null || entry.cached.reflogFingerprint !== reflogFingerprint
    )
    .map((entry) => entry.anchor)
}

/** Store cacheable `keep-active` outcomes keyed by anchor snapshot, HEAD, and reflog fingerprint. */
export async function recordCacheableKeepActiveActions(
  state: PromotionRunState,
  actions: readonly AnchorPromotionAction[],
  useKeepActiveCache: boolean
): Promise<void> {
  if (!useKeepActiveCache) {
    return
  }
  const cacheable = actions.filter(
    (action): action is Extract<AnchorPromotionAction, { kind: 'keep-active' }> =>
      action.kind === 'keep-active' && action.cacheable
  )
  if (cacheable.length === 0) {
    return
  }
  const reflogFingerprint = await getOrLoadReflogFingerprint(state)
  const { context, headSha } = state
  const { repoCommonDirKey, repoRoot, gitCommonDir } = context.repoIdentity
  for (const action of cacheable) {
    const key = buildKeepActiveCacheKey({
      repoCommonDirKey,
      currentWorktreeKey: context.currentWorktreeKey,
      anchorId: action.anchor.id,
      dedupKey: action.anchor.dedupKey,
      baseCommitSha: action.anchor.baseCommitSha,
      headSha
    })
    storeKeepActiveCacheEntry({
      key,
      repoScopeKey: repoCommonDirKey,
      repoRoot,
      gitCommonDir,
      reflogFingerprint
    })
  }
}

registerInlineChatAnchorCacheInvalidationListener((worktreePaths) => {
  clearUncommittedPromoterKeepActiveCache(worktreePaths)
})
