import { isValidGitCommitSha } from '../../shared/inline-chat/inline-chat-path-validation'
import { resolveGitCurrentBranchRef, resolveGitHeadSha } from './inline-chat-anchor-git-commands'
import type {
  InlineChatKeepAliveOnTrunkContext,
  InlineChatKeepAliveOnTrunkHook
} from './inline-chat-anchor-resolver-hooks'
import {
  isAbortError,
  isGitTimeoutError,
  isWslSkippedError
} from './inline-chat-git-error-classification'
import {
  buildAnchorEvictionPredicates,
  EMPTY_EVICTION_PREDICATES,
  evaluateTrunkEvictionPredicatesForShas
} from './inline-chat-trunk-eviction-predicates'
import { mapKeepAliveCandidatesToCommit } from './inline-chat-trunk-keep-alive-mapping'
import {
  batchCheckKeepAliveAncestryPairs,
  collectKeepAliveAncestryPairs,
  filterSnapshotsNeedingMapping,
  filterValidCommitCandidates,
  planKeepAliveWrites,
  type CandidateTrackingSnapshot
} from './inline-chat-trunk-keep-alive-plan'
import { isValidInlineChatTrunkBranchRef } from './inline-chat-trunk-ref'
import {
  hasActiveGitWorktreeOperation,
  resolveKeepAliveTrunkTarget,
  type WorktreeBaseRefResolver
} from './inline-chat-trunk-worktree-guard'

export type KeepAliveInlineChatAnchorsOptions = {
  /** Optional lookup for Repo.worktreeBaseRef (wired by InlineChatService). */
  getWorktreeBaseRef?: WorktreeBaseRefResolver
  /** Optional timestamp override for deterministic tests. */
  now?: () => number
}

async function runKeepAliveOnTrunk(
  context: InlineChatKeepAliveOnTrunkContext,
  options: KeepAliveInlineChatAnchorsOptions
): Promise<void> {
  const { db, repoIdentity, targetCommitSha, currentBranchRef, gitOptions } = context
  if (!db.isOpen() || db.readOnly || !isValidGitCommitSha(targetCommitSha)) {
    return
  }
  if (
    !currentBranchRef ||
    !currentBranchRef.startsWith('refs/heads/') ||
    !isValidInlineChatTrunkBranchRef(currentBranchRef)
  ) {
    return
  }
  const validCandidates = filterValidCommitCandidates(context.candidates)
  if (validCandidates.length === 0) {
    return
  }

  const [hasActiveOperation, liveHeadSha, liveBranchRef] = await Promise.all([
    hasActiveGitWorktreeOperation(repoIdentity.repoRoot, gitOptions),
    resolveGitHeadSha(repoIdentity.repoRoot, gitOptions),
    resolveGitCurrentBranchRef(repoIdentity.repoRoot, gitOptions)
  ])
  if (
    hasActiveOperation ||
    liveHeadSha === null ||
    liveHeadSha !== targetCommitSha ||
    liveBranchRef === null ||
    liveBranchRef !== currentBranchRef
  ) {
    return
  }

  const trunkTarget = await resolveKeepAliveTrunkTarget({
    repoIdentity,
    liveBranchRef,
    headSha: liveHeadSha,
    gitOptions,
    getWorktreeBaseRef: options.getWorktreeBaseRef
  })
  if (!trunkTarget || !db.isOpen() || db.readOnly) {
    return
  }

  const snapshots: CandidateTrackingSnapshot[] = validCandidates.map((candidate) => {
    const existingRows = db.listTrunkTrackingForAnchor(
      candidate.anchor.id,
      repoIdentity.repoCommonDirKey
    )
    const sameBranchRow =
      existingRows.find((row) => row.branchRef === trunkTarget.branchRef) ?? null
    return { candidate, existingRows, sameBranchRow }
  })

  const ancestryMap = await batchCheckKeepAliveAncestryPairs(
    repoIdentity.repoRoot,
    collectKeepAliveAncestryPairs(snapshots, trunkTarget.commitSha),
    gitOptions
  )

  const candidatesToMap = filterSnapshotsNeedingMapping(
    snapshots,
    trunkTarget.commitSha,
    ancestryMap
  )
  if (candidatesToMap.length === 0) {
    return
  }

  const mappedByAnchorId = await mapKeepAliveCandidatesToCommit({
    repoRoot: repoIdentity.repoRoot,
    targetCommitSha: liveHeadSha,
    keepAliveCommitSha: trunkTarget.commitSha,
    candidates: candidatesToMap.map((entry) => entry.candidate),
    gitOptions
  })
  const { touches, pendingUpserts, evictionShas } = planKeepAliveWrites(
    candidatesToMap,
    mappedByAnchorId,
    trunkTarget.branchRef,
    trunkTarget.commitSha,
    ancestryMap
  )

  const evaluatedEviction =
    evictionShas.size > 0
      ? await evaluateTrunkEvictionPredicatesForShas({
          repoRoot: repoIdentity.repoRoot,
          headSha: liveHeadSha,
          uniqueShas: [...evictionShas],
          gitOptions
        })
      : null

  if (!db.isOpen() || db.readOnly) {
    return
  }
  const timestamp = options.now?.()
  for (const touch of touches) {
    db.touchTrunkTracking(touch.anchorId, repoIdentity.repoCommonDirKey, touch.branchRef, timestamp)
  }
  for (const upsert of pendingUpserts) {
    const predicates =
      upsert.needsEvictionPredicates && evaluatedEviction
        ? buildAnchorEvictionPredicates(
            upsert.snapshot.existingRows,
            trunkTarget.branchRef,
            evaluatedEviction
          )
        : EMPTY_EVICTION_PREDICATES
    db.upsertTrunkTracking(
      {
        anchorId: upsert.snapshot.candidate.anchor.id,
        repoCommonDirKey: repoIdentity.repoCommonDirKey,
        branchRef: trunkTarget.branchRef,
        trackingCommitSha: trunkTarget.commitSha,
        trackingFilePath: upsert.mapped.filePath,
        trackingStartLine: upsert.mapped.startLine,
        trackingEndLine: upsert.mapped.endLine,
        ...(timestamp !== undefined ? { updatedAt: timestamp } : {})
      },
      predicates
    )
  }
}

/**
 * Create a silent trunk keep-alive hook (`InlineChatKeepAliveOnTrunkHook`).
 * Writes only to `inline_chat_anchor_tracking` and never emits `anchorUpdated`.
 */
export function createInlineChatTrunkKeepAliveHook(
  options: KeepAliveInlineChatAnchorsOptions = {}
): InlineChatKeepAliveOnTrunkHook {
  return async (context: InlineChatKeepAliveOnTrunkContext): Promise<void> => {
    try {
      await runKeepAliveOnTrunk(context, options)
    } catch (error) {
      if (isAbortError(error, context.gitOptions.signal)) {
        throw error
      }
      if (isWslSkippedError(error) || isGitTimeoutError(error, context.gitOptions.signal)) {
        return
      }
      throw error
    }
  }
}

export const keepAliveInlineChatAnchorsOnTrunk: InlineChatKeepAliveOnTrunkHook =
  createInlineChatTrunkKeepAliveHook()
