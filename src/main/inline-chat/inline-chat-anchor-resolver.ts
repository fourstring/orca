import { normalizeInlineChatRelativePath } from '../../shared/inline-chat/inline-chat-path-validation'
import type { ResolveInlineChatsForFileResult } from '../../shared/inline-chat/inline-chat-types'
import {
  resolveGitCurrentBranchRef,
  resolveRepoRelativeAnchorPath,
  type InlineChatGitCommandOptions
} from './inline-chat-anchor-git-commands'
import {
  buildEmptyAnchorResolutionResult,
  partitionResolvedCommitAnchors,
  prioritizeMatchingCommitAnchors,
  resolveRepoRelativeOldPath,
  resolveTargetCommitSha,
  runPromoteUncommittedIfNeeded,
  type ResolveInlineChatAnchorsInput
} from './inline-chat-anchor-resolver-hooks'
import { resolveFolderAnchorsForFile } from './inline-chat-folder-anchor'
import {
  buildCommitAnchorCandidates,
  type InlineChatCommitAnchorWithCandidates
} from './inline-chat-git-commit-candidates'
import { resolveGitCommitAnchors } from './inline-chat-git-commit-resolution'
import {
  classifyUnavailableGitReason,
  isAbortError,
  isGitTimeoutError,
  isWslSkippedError
} from './inline-chat-git-error-classification'
import {
  resolveInlineChatRepoIdentity,
  toInlineChatRepoIdentitySummary
} from './inline-chat-repo-identity'
import { resolveUncommittedAnchorsForView } from './inline-chat-uncommitted-anchor'

export {
  batchCheckGitObjects,
  buildGitBlobSpec,
  buildGitIndexBlobSpec,
  diffGitBlobsUnifiedZero,
  invalidateInlineChatAnchorResolverCaches,
  isGitCommitAncestor,
  readCommitMetadata,
  readDiskFileText,
  readGitBlobText,
  registerInlineChatAnchorCacheInvalidationListener,
  resolveGitCurrentBranchRef,
  resolveGitHeadSha,
  resolveHostDiskFilePath,
  resolveRepoRelativeAnchorPath
} from './inline-chat-anchor-git-commands'
export { classifyInlineChatAnchorForCreate } from './inline-chat-anchor-creation'
export {
  computeSelectedLinesFingerprint,
  relocateAnchorByHashAndContext
} from './inline-chat-anchor-fingerprint'
export type {
  ClassifiedInlineChatAnchor,
  ClassifyInlineChatAnchorInput
} from './inline-chat-anchor-creation'
export type {
  InlineChatAnchorResolverHooks,
  InlineChatDiscoverRenamedPathsContext,
  InlineChatDiscoverRenamedPathsHook,
  InlineChatDiscoverRenamedPathsResult,
  InlineChatKeepAliveOnTrunkContext,
  InlineChatKeepAliveOnTrunkHook,
  InlineChatPromoteUncommittedContext,
  InlineChatPromoteUncommittedHook,
  ResolveInlineChatAnchorsInput
} from './inline-chat-anchor-resolver-hooks'
export type {
  InlineChatAnchorRefCandidate,
  InlineChatCommitAnchorWithCandidates,
  InlineChatKeepAliveCandidate
} from './inline-chat-git-commit-candidates'
export type {
  DiffGitBlobsOptions,
  GitBatchCheckEntry,
  GitBatchObjectType,
  InlineChatAnchorCacheInvalidationListener,
  InlineChatCommitMetadata,
  InlineChatGitBufferExec,
  InlineChatGitCommandOptions,
  ReadDiskFileTextOptions
} from './inline-chat-anchor-git-commands'
export type {
  InlineChatSelectedLinesFingerprint,
  InlineChatTextReadResult,
  InlineChatWindowHashCache,
  RelocateAnchorFingerprintInput
} from './inline-chat-anchor-fingerprint'
export type {
  ResolveInlineChatThreadInput,
  ResolveInlineChatThreadProjector
} from './inline-chat-folder-anchor'

const EMPTY_ID_SET: ReadonlySet<string> = new Set()

/** Resolve all inline chat anchors for a file view across Git (commit/index/working-tree) and Folder workspaces. */
export async function resolveInlineChatAnchorsForFile(
  input: ResolveInlineChatAnchorsInput
): Promise<ResolveInlineChatsForFileResult> {
  const normalizedInputPath = normalizeInlineChatRelativePath(input.filePath)
  const platform = input.repoIdentityOptions?.platform ?? process.platform
  const repoIdentity =
    input.repoIdentity ??
    (await resolveInlineChatRepoIdentity(
      input.workspaceRoot,
      normalizedInputPath,
      input.repoIdentityOptions
    ))
  const identitySummary = toInlineChatRepoIdentitySummary(repoIdentity)
  if (repoIdentity.kind === 'unavailable') {
    return buildEmptyAnchorResolutionResult(identitySummary)
  }

  if (
    (await input.db.countAnchorsForRepo(repoIdentity.repoCommonDirKey, repoIdentity.remoteKeys)) ===
    0
  ) {
    return buildEmptyAnchorResolutionResult(identitySummary)
  }

  // Recompute from workspaceRoot + filePath whenever a pre-resolved repoIdentity is supplied (may belong to a sibling file).
  const anchorFilePath =
    input.repoIdentity !== undefined || repoIdentity.anchorFilePath === null
      ? await resolveRepoRelativeAnchorPath(
          input.workspaceRoot,
          normalizedInputPath,
          repoIdentity.repoRoot,
          platform
        )
      : repoIdentity.anchorFilePath
  const currentWorktreeKey = input.currentWorktreeKey ?? null

  if (repoIdentity.kind === 'folder' || input.viewTarget.kind === 'folder') {
    const items = await input.db.listAnchorsForRepo(
      repoIdentity.repoCommonDirKey,
      repoIdentity.remoteKeys
    )
    const folderResult = await resolveFolderAnchorsForFile({
      repoRoot: repoIdentity.repoRoot,
      anchorFilePath,
      items,
      currentWorktreeIdentityKey: currentWorktreeKey,
      ...(repoIdentity.kind === 'git' && repoIdentity.wslDistro
        ? { wslDistro: repoIdentity.wslDistro }
        : {}),
      platform,
      projectThread: input.projectThread
    })
    return {
      repoIdentity: identitySummary,
      anchored: folderResult.anchored,
      unanchored: folderResult.unanchored,
      hasHiddenNonAncestorUnanchored: false,
      renameLimitExceeded: false,
      renameLookupTimedOut: false
    }
  }

  const gitOptions: InlineChatGitCommandOptions = {
    ...input.gitOptions,
    repoCommonDirKey: repoIdentity.repoCommonDirKey,
    gitCommonDir: repoIdentity.gitCommonDir,
    ...(repoIdentity.wslDistro ? { wslDistro: repoIdentity.wslDistro } : {})
  }
  const repoRelativeOldPath = await resolveRepoRelativeOldPath(
    input.workspaceRoot,
    repoIdentity,
    input.workingTreeOldPath,
    platform
  )
  const lookupPath = repoRelativeOldPath ?? anchorFilePath

  try {
    const targetCommitSha = await resolveTargetCommitSha(
      repoIdentity.repoRoot,
      input.viewTarget,
      gitOptions
    )

    await runPromoteUncommittedIfNeeded({
      input,
      repoIdentity,
      currentWorktreeKey,
      targetCommitSha,
      gitOptions
    })

    const items = await input.db.listAnchorsForRepo(
      repoIdentity.repoCommonDirKey,
      repoIdentity.remoteKeys
    )
    const rawCommitItems = items.filter((item) => item.anchor.anchorKind === 'commit')
    const isWorkspaceHeadTarget = input.viewTarget.kind !== 'commit'
    const commitAnchors: InlineChatCommitAnchorWithCandidates[] = rawCommitItems.map((item) => ({
      item,
      candidates: buildCommitAnchorCandidates(item, null)
    }))
    const initialKnownPaths = new Set<string>([
      anchorFilePath,
      ...(repoRelativeOldPath ? [repoRelativeOldPath] : [])
    ])

    let knownPaths: ReadonlySet<string> = initialKnownPaths
    let excludedAnchorIds: ReadonlySet<string> = EMPTY_ID_SET
    let renameLimitExceeded = false
    let renameLookupTimedOut = false
    if (input.hooks?.discoverRenamedPaths && targetCommitSha !== null && commitAnchors.length > 0) {
      const discovered = await input.hooks.discoverRenamedPaths({
        repoIdentity,
        targetCommitSha,
        anchorFilePath,
        workingTreeOldPath: repoRelativeOldPath,
        lookupPath,
        initialKnownPaths,
        commitAnchors,
        gitOptions
      })
      knownPaths = discovered.knownPaths
      excludedAnchorIds = discovered.excludedAnchorIds
      renameLimitExceeded = discovered.renameLimitExceeded
      renameLookupTimedOut = discovered.renameLookupTimedOut
    }

    const filteredCommitAnchors = commitAnchors.filter(
      (entry) =>
        !excludedAnchorIds.has(entry.item.anchor.id) &&
        entry.candidates.some((candidate) => knownPaths.has(candidate.filePath))
    )
    const { matchingCommitAnchors, currentBranchRef } = await prioritizeMatchingCommitAnchors(
      repoIdentity.repoRoot,
      filteredCommitAnchors,
      gitOptions
    )

    const commitOutcome = await resolveGitCommitAnchors({
      repoIdentity,
      targetCommitSha,
      anchorFilePath,
      lookupPath,
      knownPaths,
      viewTarget: input.viewTarget,
      matchingCommitAnchors,
      currentWorktreeIdentityKey: currentWorktreeKey,
      gitOptions,
      projectThread: input.projectThread
    })

    if (
      isWorkspaceHeadTarget &&
      targetCommitSha !== null &&
      input.hooks?.keepAliveOnTrunk &&
      !input.db.readOnly &&
      commitOutcome.keepAliveCandidates.length > 0
    ) {
      const branchRefForKeepAlive =
        currentBranchRef !== undefined
          ? currentBranchRef
          : await resolveGitCurrentBranchRef(repoIdentity.repoRoot, gitOptions)
      await input.hooks.keepAliveOnTrunk({
        db: input.db,
        repoIdentity,
        targetCommitSha,
        currentBranchRef: branchRefForKeepAlive,
        candidates: commitOutcome.keepAliveCandidates,
        gitOptions
      })
    }

    const { anchored, unanchored, hasHiddenNonAncestorUnanchored } = partitionResolvedCommitAnchors(
      commitOutcome.entries,
      input.includeNonAncestorUnanchored === true
    )

    if (input.viewTarget.kind === 'index' || input.viewTarget.kind === 'working-tree') {
      const uncommittedOutcome = await resolveUncommittedAnchorsForView({
        repoRoot: repoIdentity.repoRoot,
        repoCommonDirKey: repoIdentity.repoCommonDirKey,
        anchorFilePath,
        workingTreeOldPath: repoRelativeOldPath,
        viewKind: input.viewTarget.kind,
        currentWorktreeKey,
        items,
        existingLiveSource: commitOutcome.liveSourceRead,
        gitOptions,
        projectThread: input.projectThread
      })
      anchored.push(...uncommittedOutcome.anchored)
      unanchored.push(...uncommittedOutcome.unanchored)
    }

    return {
      repoIdentity: identitySummary,
      anchored,
      unanchored,
      hasHiddenNonAncestorUnanchored,
      renameLimitExceeded,
      renameLookupTimedOut
    }
  } catch (error) {
    if (isAbortError(error, gitOptions.signal)) {
      throw error
    }
    if (isWslSkippedError(error) || isGitTimeoutError(error, gitOptions.signal)) {
      return buildEmptyAnchorResolutionResult({
        kind: 'unavailable',
        reason: classifyUnavailableGitReason(error, gitOptions.signal)
      })
    }
    throw error
  }
}
