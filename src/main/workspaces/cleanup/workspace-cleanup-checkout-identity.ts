// Runtime- and host-aware checkout identity matching for destructive workspace cleanup.
// Deliberately separate from the shared UI `worktreeIdentityKey` so byte-exact POSIX/SSH/WSL tails
// never collide via Unicode NFC folding, and WSL aliases never collide with raw SMB UNC paths.
import {
  LOCAL_EXECUTION_HOST_ID,
  normalizeExecutionHostId,
  type ExecutionHostId
} from '../../../shared/execution-host/execution-host'
import { normalizeRuntimePathSeparators } from '../../../shared/file-access/cross-platform-path'
import { FOLDER_WORKSPACE_INSTANCE_SEPARATOR, splitWorktreeId } from '../../../shared/worktree/id'
import { isCanonicalFolderWorkspaceInstanceUuid } from '../../runtime/agent-session/records/agent-session-workspace-attention'

export type WorkspaceCleanupCheckoutIdentityOptions = {
  hostId?: ExecutionHostId
  platform?: NodeJS.Platform
}

export type WorkspaceCleanupCheckoutLookupResult<T> =
  | { readonly kind: 'exact'; readonly value: T }
  | { readonly kind: 'alias'; readonly value: T }
  | { readonly kind: 'missing' }
  | { readonly kind: 'ambiguous' }

export type WorkspaceCleanupCheckoutIndex<T> = {
  lookup(queryId: string): WorkspaceCleanupCheckoutLookupResult<T>
  getUnique(queryId: string): T | undefined
  hasUniqueMatch(queryId: string): boolean
}

type CheckoutAliasNamespace = 'remote' | 'wsl' | 'unc' | 'drive' | 'posix'

function splitFolderSuffix(worktreePath: string): { path: string; suffix: string } {
  const suffixAt = worktreePath.lastIndexOf(FOLDER_WORKSPACE_INSTANCE_SEPARATOR)
  if (suffixAt <= 0) {
    return { path: worktreePath, suffix: '' }
  }
  const instanceId = worktreePath.slice(suffixAt + FOLDER_WORKSPACE_INSTANCE_SEPARATOR.length)
  return isCanonicalFolderWorkspaceInstanceUuid(instanceId)
    ? { path: worktreePath.slice(0, suffixAt), suffix: worktreePath.slice(suffixAt) }
    : { path: worktreePath, suffix: '' }
}

function trimTrailingSlash(value: string): string {
  if (!value.endsWith('/') || value === '/' || /^[A-Za-z]:\/$/.test(value)) {
    return value
  }
  return value.replace(/\/+$/, '')
}

function collapsePosixSlashes(value: string): string {
  return value.includes('//') ? value.replace(/\/+/g, '/') : value
}

function stripWindowsExtendedPrefix(rawPath: string): string {
  if (/^\\\\\?\\UNC\\/i.test(rawPath)) {
    return `\\\\${rawPath.slice(8)}`
  }
  if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(rawPath)) {
    return rawPath.slice(4)
  }
  return rawPath
}

function classifyCheckoutPath(
  rawPath: string,
  hostId: ExecutionHostId,
  platform: NodeJS.Platform
): { namespace: CheckoutAliasNamespace; components: readonly string[] } {
  const normalizedHostId = normalizeExecutionHostId(hostId)
  // Remote/SSH hosts may be byte-exact Linux filesystems; never fold case, slashes, or Unicode.
  if (normalizedHostId !== LOCAL_EXECUTION_HOST_ID) {
    return { namespace: 'remote', components: [normalizedHostId ?? hostId, rawPath] }
  }
  const localPath = stripWindowsExtendedPrefix(rawPath)
  // Proven WSL UNC aliases: fold host + distro name only, keeping the Linux tail byte-exact and case-sensitive.
  if (/^(?:\\\\|\/\/)(?:wsl\.localhost|wsl\$)[\\/][^\\/]+/i.test(localPath)) {
    const normalized = trimTrailingSlash(normalizeRuntimePathSeparators(localPath))
    const match = normalized.match(/^\/\/(?:wsl\.localhost|wsl\$)\/([^/]+)(\/[\s\S]*)?$/i)
    if (match) {
      return { namespace: 'wsl', components: [match[1].toLowerCase(), match[2] ?? ''] }
    }
  }
  // Proven Windows drive path: fold separators and ASCII/case, without Unicode NFC folding.
  if (/^[A-Za-z]:[\\/]/.test(localPath)) {
    return {
      namespace: 'drive',
      components: [trimTrailingSlash(normalizeRuntimePathSeparators(localPath)).toLowerCase()]
    }
  }
  // Proven Windows SMB UNC path (`\\server\share\...` or mixed-slash `\\server/share/...`): kept in a
  // distinct `unc` namespace so an SMB server named `wsl` can never collide with a `\\wsl$\` mount.
  const isBackslashUnc = /^\\\\[^\\/]+[\\/][^\\/]+/.test(localPath)
  const isLocalWinForwardUnc = platform === 'win32' && /^\/\/[^\\/]+[\\/][^\\/]+/.test(localPath)
  if (isBackslashUnc || isLocalWinForwardUnc) {
    return {
      namespace: 'unc',
      components: [trimTrailingSlash(normalizeRuntimePathSeparators(localPath)).toLowerCase()]
    }
  }
  // Local POSIX path: NFC only on macOS (HFS+/APFS); Linux and POSIX paths on other platforms stay byte-exact.
  const posixPath = platform === 'darwin' ? localPath.normalize('NFC') : localPath
  return { namespace: 'posix', components: [trimTrailingSlash(collapsePosixSlashes(posixPath))] }
}

/**
 * Computes a typed, runtime-aware alias key for destructive workspace cleanup matching.
 * Preserves repo IDs, explicit path namespace (`wsl` vs `unc` vs `drive` vs `posix` vs `remote`),
 * folder-workspace instance suffixes, WSL distro boundaries, and byte-exact POSIX/SSH/WSL tails.
 */
export function workspaceCleanupCheckoutAliasKey(
  worktreeId: string,
  options: WorkspaceCleanupCheckoutIdentityOptions = {}
): string {
  const parsed = splitWorktreeId(worktreeId)
  if (!parsed || !parsed.repoId || !parsed.worktreePath) {
    return JSON.stringify(['raw', worktreeId])
  }
  const hostId = options.hostId ?? LOCAL_EXECUTION_HOST_ID
  const platform = options.platform ?? process.platform
  const { path, suffix } = splitFolderSuffix(parsed.worktreePath)
  const { namespace, components } = classifyCheckoutPath(path, hostId, platform)
  return JSON.stringify(['v1', parsed.repoId, namespace, ...components, suffix])
}

/**
 * Exact-ID-first, unique-safe-alias-second lookup index that rejects ambiguous aliases rather than
 * silently using last-writer-wins.
 */
export function createWorkspaceCleanupCheckoutIndex<T>(
  entries: Iterable<{ id: string; value: T }>,
  options: WorkspaceCleanupCheckoutIdentityOptions = {}
): WorkspaceCleanupCheckoutIndex<T> {
  const exact = new Map<string, { value: T; duplicate: boolean }>()
  const byAlias = new Map<string, { id: string; value: T }[]>()
  for (const entry of entries) {
    const existingExact = exact.get(entry.id)
    if (existingExact) {
      existingExact.duplicate = true
    } else {
      exact.set(entry.id, { value: entry.value, duplicate: false })
    }
    const alias = workspaceCleanupCheckoutAliasKey(entry.id, options)
    const bucket = byAlias.get(alias)
    if (bucket) {
      bucket.push(entry)
    } else {
      byAlias.set(alias, [entry])
    }
  }

  const lookup = (queryId: string): WorkspaceCleanupCheckoutLookupResult<T> => {
    const exactEntry = exact.get(queryId)
    if (exactEntry) {
      return exactEntry.duplicate
        ? { kind: 'ambiguous' }
        : { kind: 'exact', value: exactEntry.value }
    }
    const bucket = byAlias.get(workspaceCleanupCheckoutAliasKey(queryId, options))
    if (!bucket || bucket.length === 0) {
      return { kind: 'missing' }
    }
    if (bucket.length > 1) {
      return { kind: 'ambiguous' }
    }
    return { kind: 'alias', value: bucket[0]!.value }
  }

  return {
    lookup,
    getUnique(queryId) {
      const result = lookup(queryId)
      return result.kind === 'exact' || result.kind === 'alias' ? result.value : undefined
    },
    hasUniqueMatch(queryId) {
      const result = lookup(queryId)
      return result.kind === 'exact' || result.kind === 'alias'
    }
  }
}

/**
 * Bijectively matches discovered worktrees to requested target IDs: exact IDs match first, and an
 * unclaimed target falls back ONLY to a unique unclaimed safe alias with zero collision in either set.
 */
export function matchWorkspaceCleanupWorktreesToTargets(
  worktreeIds: readonly string[],
  targetWorktreeIds: ReadonlySet<string>,
  options: WorkspaceCleanupCheckoutIdentityOptions = {}
): Map<string, string> {
  const matchedTargetByWorktreeId = new Map<string, string>()
  const claimedTargets = new Set<string>()
  const worktreeIndex = createWorkspaceCleanupCheckoutIndex(
    worktreeIds.map((id) => ({ id, value: id })),
    options
  )
  const targetIndex = createWorkspaceCleanupCheckoutIndex(
    [...targetWorktreeIds].map((id) => ({ id, value: id })),
    options
  )

  // Pass 1: exact matches always win and reserve both sides (rejecting duplicate worktree IDs).
  for (const worktreeId of worktreeIds) {
    if (
      targetWorktreeIds.has(worktreeId) &&
      !matchedTargetByWorktreeId.has(worktreeId) &&
      worktreeIndex.lookup(worktreeId).kind === 'exact'
    ) {
      matchedTargetByWorktreeId.set(worktreeId, worktreeId)
      claimedTargets.add(worktreeId)
    }
  }

  // Pass 2: unclaimed targets fall back only to a unique, unclaimed safe alias in both directions.
  for (const targetId of targetWorktreeIds) {
    if (claimedTargets.has(targetId)) {
      continue
    }
    const hit = worktreeIndex.lookup(targetId)
    if (hit.kind !== 'alias' || matchedTargetByWorktreeId.has(hit.value)) {
      continue
    }
    const reverse = targetIndex.lookup(hit.value)
    if (reverse.kind !== 'alias' || reverse.value !== targetId) {
      continue
    }
    matchedTargetByWorktreeId.set(hit.value, targetId)
    claimedTargets.add(targetId)
  }

  return matchedTargetByWorktreeId
}

/**
 * Computes a reverse-unique 1-to-1 map from requested `targetWorktreeIds` to scanned candidates.
 * Each candidate is consumed at most once; duplicate or ambiguous candidates are withheld.
 */
export function assignWorkspaceCleanupCandidatesToTargets<T>(
  candidates: readonly { readonly id: string; readonly value: T }[],
  targetWorktreeIds: ReadonlySet<string>,
  options: WorkspaceCleanupCheckoutIdentityOptions = {}
): Map<string, T> {
  const uniqueById = new Map<string, T>()
  const duplicateIds = new Set<string>()
  for (const entry of candidates) {
    if (duplicateIds.has(entry.id)) {
      continue
    }
    if (uniqueById.has(entry.id)) {
      uniqueById.delete(entry.id)
      duplicateIds.add(entry.id)
    } else {
      uniqueById.set(entry.id, entry.value)
    }
  }
  const matched = matchWorkspaceCleanupWorktreesToTargets(
    candidates.map((entry) => entry.id),
    targetWorktreeIds,
    options
  )
  const assignedByTargetId = new Map<string, T>()
  for (const [candidateId, targetId] of matched) {
    if (duplicateIds.has(candidateId) || assignedByTargetId.has(targetId)) {
      continue
    }
    const value = uniqueById.get(candidateId)
    if (value !== undefined) {
      assignedByTargetId.set(targetId, value)
    }
  }
  return assignedByTargetId
}

/** Retains entries whose canonical key matches a kept target ID directly or via a unique safe alias. */
export function keepMatchedWorkspaceCleanupEntries<T>(
  entries: ReadonlyMap<string, T>,
  keptIds: Iterable<string>,
  options: WorkspaceCleanupCheckoutIdentityOptions = {}
): Map<string, T> {
  const matched = matchWorkspaceCleanupWorktreesToTargets(
    [...entries.keys()],
    new Set(keptIds),
    options
  )
  const kept = new Map<string, T>()
  for (const entryId of matched.keys()) {
    const entry = entries.get(entryId)
    if (entry !== undefined) {
      kept.set(entryId, entry)
    }
  }
  return kept
}
