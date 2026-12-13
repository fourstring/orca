import { isPathInsideOrEqual } from '../../shared/file-access/cross-platform-path'
import { isWslUncPath } from '../../shared/file-access/wsl-paths'
import {
  areGitMetadataStampsFresh,
  type GitMetadataFileStamp
} from './inline-chat-git-metadata-stamps'
import {
  computeAnchorFilePath,
  hasLocalDotGitMarker,
  type ResolvedProbeTarget
} from './inline-chat-probe-target'
import {
  normalizeInlineChatIdentityPath,
  normalizeInlineChatLexicalPath
} from './inline-chat-repo-identity-paths'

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
