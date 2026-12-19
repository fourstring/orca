import {
  isValidGitCommitSha,
  normalizeInlineChatRelativePath
} from '../../shared/inline-chat/inline-chat-path-validation'
import type {
  InlineChatRepoIdentitySummary,
  InlineChatViewTarget,
  ResolveInlineChatsForFileResult,
  ResolvedInlineAnchor
} from '../../shared/inline-chat/inline-chat-types'
import {
  resolveGitCurrentBranchRef,
  resolveGitHeadSha,
  type InlineChatGitCommandOptions
} from './inline-chat-anchor-git-commands'
import type { InlineChatDatabaseClient } from './db-worker/inline-chat-db-client-interface'
import type { InlineChatAnchorRecord } from './inline-chat-database-types'
import type { ResolveInlineChatThreadProjector } from './inline-chat-folder-anchor'
import {
  buildCommitAnchorCandidates,
  type InlineChatCommitAnchorWithCandidates,
  type InlineChatKeepAliveCandidate,
  type ResolvedCommitAnchorEntry
} from './inline-chat-git-commit-candidates'
import { computeAnchorFilePath, resolveProbeTarget } from './inline-chat-probe-target'
import type {
  InlineChatGitRepoIdentity,
  InlineChatRepoIdentity,
  ResolveInlineChatRepoIdentityOptions
} from './inline-chat-repo-identity'

export type InlineChatPromoteUncommittedContext = {
  db: InlineChatDatabaseClient
  repoIdentity: InlineChatGitRepoIdentity
  currentWorktreeKey: string
  headSha: string | null
  activeUncommittedAnchors: readonly InlineChatAnchorRecord[]
  gitOptions: InlineChatGitCommandOptions
}

export type InlineChatPromoteUncommittedHook = (
  context: InlineChatPromoteUncommittedContext
) => Promise<void>

export type InlineChatDiscoverRenamedPathsContext = {
  repoIdentity: InlineChatGitRepoIdentity
  targetCommitSha: string
  anchorFilePath: string
  workingTreeOldPath: string | null
  lookupPath: string
  initialKnownPaths: ReadonlySet<string>
  commitAnchors: readonly InlineChatCommitAnchorWithCandidates[]
  gitOptions: InlineChatGitCommandOptions
}

export type InlineChatDiscoverRenamedPathsResult = {
  knownPaths: ReadonlySet<string>
  excludedAnchorIds: ReadonlySet<string>
  renameLimitExceeded: boolean
  renameLookupTimedOut: boolean
}

export type InlineChatDiscoverRenamedPathsHook = (
  context: InlineChatDiscoverRenamedPathsContext
) => Promise<InlineChatDiscoverRenamedPathsResult>

export type InlineChatKeepAliveOnTrunkContext = {
  db: InlineChatDatabaseClient
  repoIdentity: InlineChatGitRepoIdentity
  targetCommitSha: string
  currentBranchRef: string | null
  candidates: readonly InlineChatKeepAliveCandidate[]
  gitOptions: InlineChatGitCommandOptions
}

export type InlineChatKeepAliveOnTrunkHook = (
  context: InlineChatKeepAliveOnTrunkContext
) => Promise<void>

export type InlineChatAnchorResolverHooks = {
  promoteUncommitted?: InlineChatPromoteUncommittedHook
  discoverRenamedPaths?: InlineChatDiscoverRenamedPathsHook
  keepAliveOnTrunk?: InlineChatKeepAliveOnTrunkHook
}

export type ResolveInlineChatAnchorsInput = {
  db: InlineChatDatabaseClient
  workspaceRoot: string
  filePath: string
  viewTarget: InlineChatViewTarget
  currentWorktreeKey?: string | null
  workingTreeOldPath?: string | null
  includeNonAncestorUnanchored?: boolean
  repoIdentity?: InlineChatRepoIdentity
  repoIdentityOptions?: ResolveInlineChatRepoIdentityOptions
  gitOptions?: InlineChatGitCommandOptions
  hooks?: InlineChatAnchorResolverHooks
  projectThread?: ResolveInlineChatThreadProjector
}

export function buildEmptyAnchorResolutionResult(
  repoIdentity: InlineChatRepoIdentitySummary
): ResolveInlineChatsForFileResult {
  return {
    repoIdentity,
    anchored: [],
    unanchored: [],
    hasHiddenNonAncestorUnanchored: false,
    renameLimitExceeded: false,
    renameLookupTimedOut: false
  }
}

export async function resolveRepoRelativeOldPath(
  workspaceRoot: string,
  repoIdentity: InlineChatGitRepoIdentity,
  workingTreeOldPath: string | null | undefined,
  platform: NodeJS.Platform
): Promise<string | null> {
  if (!workingTreeOldPath) {
    return null
  }
  const normalizedOld = normalizeInlineChatRelativePath(workingTreeOldPath)
  const probe = await resolveProbeTarget(workspaceRoot, normalizedOld, platform)
  return computeAnchorFilePath(probe, repoIdentity.repoRoot, { platform })
}

export async function resolveTargetCommitSha(
  repoRoot: string,
  viewTarget: Exclude<InlineChatViewTarget, { kind: 'folder' }>,
  gitOptions: InlineChatGitCommandOptions
): Promise<string | null> {
  if (viewTarget.kind === 'commit') {
    if (!isValidGitCommitSha(viewTarget.commitSha)) {
      throw new Error(`Invalid commit SHA: ${viewTarget.commitSha}`)
    }
    return viewTarget.commitSha
  }
  if (viewTarget.headSha !== null) {
    if (!isValidGitCommitSha(viewTarget.headSha)) {
      throw new Error(`Invalid HEAD commit SHA: ${viewTarget.headSha}`)
    }
    return viewTarget.headSha
  }
  return resolveGitHeadSha(repoRoot, gitOptions)
}

export function partitionResolvedCommitAnchors(
  entries: readonly ResolvedCommitAnchorEntry[],
  includeNonAncestor: boolean
): {
  anchored: ResolvedInlineAnchor[]
  unanchored: ResolvedInlineAnchor[]
  hasHiddenNonAncestorUnanchored: boolean
} {
  const anchored: ResolvedInlineAnchor[] = []
  const unanchored: ResolvedInlineAnchor[] = []
  let hasHiddenNonAncestorUnanchored = false
  for (const entry of entries) {
    if (entry.resolved.resolution.kind === 'anchored') {
      anchored.push(entry.resolved)
      continue
    }
    if (entry.resolved.isAncestorCommit || entry.isSameStoreCommitMissing || includeNonAncestor) {
      unanchored.push(entry.resolved)
    } else {
      hasHiddenNonAncestorUnanchored = true
    }
  }
  return { anchored, unanchored, hasHiddenNonAncestorUnanchored }
}

export async function runPromoteUncommittedIfNeeded(params: {
  input: ResolveInlineChatAnchorsInput
  repoIdentity: InlineChatGitRepoIdentity
  currentWorktreeKey: string | null
  targetCommitSha: string | null
  gitOptions: InlineChatGitCommandOptions
}): Promise<void> {
  const promote = params.input.hooks?.promoteUncommitted
  if (!promote || !params.currentWorktreeKey || params.input.db.readOnly) {
    return
  }
  const activeUncommitted = (
    await params.input.db.listActiveUncommittedAnchorsForWorktree(params.currentWorktreeKey)
  ).filter((anchor) => anchor.repoCommonDirKey === params.repoIdentity.repoCommonDirKey)
  if (activeUncommitted.length === 0) {
    return
  }
  const workspaceHeadSha =
    params.input.viewTarget.kind === 'commit'
      ? await resolveGitHeadSha(params.repoIdentity.repoRoot, params.gitOptions)
      : params.targetCommitSha
  await promote({
    db: params.input.db,
    repoIdentity: params.repoIdentity,
    currentWorktreeKey: params.currentWorktreeKey,
    headSha: workspaceHeadSha,
    activeUncommittedAnchors: activeUncommitted,
    gitOptions: params.gitOptions
  })
}

export async function prioritizeMatchingCommitAnchors(
  repoRoot: string,
  matchingCommitAnchors: readonly InlineChatCommitAnchorWithCandidates[],
  gitOptions: InlineChatGitCommandOptions
): Promise<{
  matchingCommitAnchors: readonly InlineChatCommitAnchorWithCandidates[]
  currentBranchRef: string | null | undefined
}> {
  if (!matchingCommitAnchors.some((entry) => entry.item.tracking.length > 1)) {
    return { matchingCommitAnchors, currentBranchRef: undefined }
  }
  const currentBranchRef = await resolveGitCurrentBranchRef(repoRoot, gitOptions)
  if (currentBranchRef === null) {
    return { matchingCommitAnchors, currentBranchRef }
  }
  return {
    currentBranchRef,
    matchingCommitAnchors: matchingCommitAnchors.map((entry) =>
      entry.item.tracking.length > 1
        ? {
            item: entry.item,
            candidates: buildCommitAnchorCandidates(entry.item, currentBranchRef)
          }
        : entry
    )
  }
}
