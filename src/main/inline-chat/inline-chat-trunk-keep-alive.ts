import { isValidGitCommitSha } from '../../shared/inline-chat/inline-chat-path-validation'
import type {
  InlineChatKeepAliveOnTrunkContext,
  InlineChatKeepAliveOnTrunkHook
} from './inline-chat-anchor-resolver-hooks'
import type { InlineChatAnchorRecord } from './inline-chat-database-types'
import { isAbortError } from './inline-chat-git-error-classification'
import {
  buildAnchorEvictionPredicates,
  EMPTY_EVICTION_PREDICATES,
  evaluateTrunkEvictionPredicatesForShas
} from './inline-chat-trunk-eviction-predicates'
import { mapKeepAliveCandidatesToCommit } from './inline-chat-trunk-keep-alive-mapping'
import {
  batchCheckKeepAliveAncestryPairs,
  collectKeepAliveAncestryPairs,
  filterOutSteadyStateNoOps,
  filterValidCommitCandidates,
  partitionSnapshotsAfterAncestry,
  planKeepAliveUpserts,
  type CandidateTrackingSnapshot
} from './inline-chat-trunk-keep-alive-plan'
import { isValidInlineChatTrunkBranchRef } from './inline-chat-trunk-ref'
import {
  probeKeepAliveWorktreeState,
  resolveKeepAliveTrunkTarget,
  type WorktreeBaseRefResolver
} from './inline-chat-trunk-worktree-guard'

export type KeepAliveInlineChatAnchorsOptions = {
  /** Optional lookup for Repo.worktreeBaseRef (wired by InlineChatService). */
  getWorktreeBaseRef?: WorktreeBaseRefResolver
  /** Optional timestamp override for deterministic tests. */
  now?: () => number
}

function isAnchorUnchangedForKeepAlive(
  liveAnchor: InlineChatAnchorRecord | null,
  original: InlineChatAnchorRecord
): boolean {
  return (
    liveAnchor !== null &&
    liveAnchor.anchorKind === 'commit' &&
    liveAnchor.dedupKey === original.dedupKey &&
    liveAnchor.reanchoredHistoryJson === original.reanchoredHistoryJson &&
    liveAnchor.originCommitSha === original.originCommitSha &&
    liveAnchor.anchorFilePath === original.anchorFilePath &&
    liveAnchor.startLine === original.startLine &&
    liveAnchor.endLine === original.endLine
  )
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

  const worktreeState = await probeKeepAliveWorktreeState({
    repoRoot: repoIdentity.repoRoot,
    expectedHeadSha: targetCommitSha,
    expectedBranchRef: currentBranchRef,
    gitOptions
  })
  if (!worktreeState.ok) {
    return
  }

  const trunkTarget = await resolveKeepAliveTrunkTarget({
    repoIdentity,
    liveBranchRef: worktreeState.branchRef,
    headSha: worktreeState.headSha,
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

  const activeSnapshots = filterOutSteadyStateNoOps(snapshots, trunkTarget)
  if (activeSnapshots.length === 0) {
    return
  }

  const ancestryMap = await batchCheckKeepAliveAncestryPairs(
    repoIdentity.repoRoot,
    collectKeepAliveAncestryPairs(activeSnapshots, trunkTarget.commitSha),
    gitOptions
  )

  const { touches, candidatesToMap } = partitionSnapshotsAfterAncestry(
    activeSnapshots,
    trunkTarget.commitSha,
    ancestryMap
  )
  if (touches.length === 0 && candidatesToMap.length === 0) {
    return
  }

  const mappedByAnchorId =
    candidatesToMap.length > 0
      ? await mapKeepAliveCandidatesToCommit({
          repoRoot: repoIdentity.repoRoot,
          targetCommitSha: worktreeState.headSha,
          keepAliveCommitSha: trunkTarget.commitSha,
          candidates: candidatesToMap.map((entry) => entry.candidate),
          gitOptions
        })
      : new Map()
  const { pendingUpserts, evictionShas } = planKeepAliveUpserts(
    candidatesToMap,
    mappedByAnchorId,
    trunkTarget.branchRef,
    trunkTarget.commitSha
  )

  const evaluatedEviction =
    evictionShas.size > 0
      ? await evaluateTrunkEvictionPredicatesForShas({
          repoRoot: repoIdentity.repoRoot,
          headSha: worktreeState.headSha,
          uniqueShas: [...evictionShas],
          gitOptions
        })
      : null

  if (!db.isOpen() || db.readOnly) {
    return
  }
  const timestamp = options.now?.()

  // Synchronous write phase (zero intervening awaits): re-validate anchor identity and tracking row
  // so mid-async reanchors or concurrent newer worktree writes are never poisoned or downgraded.
  for (const touch of touches) {
    const anchor = touch.snapshot.candidate.anchor
    if (!isAnchorUnchangedForKeepAlive(db.getAnchorById(anchor.id), anchor)) {
      continue
    }
    const liveCovering = db
      .listTrunkTrackingForAnchor(anchor.id, repoIdentity.repoCommonDirKey)
      .find((row) => row.branchRef === touch.branchRef)
    if (!liveCovering || liveCovering.trackingCommitSha !== touch.expectedCommitSha) {
      continue
    }
    db.touchTrunkTracking(anchor.id, repoIdentity.repoCommonDirKey, touch.branchRef, timestamp)
  }

  for (const upsert of pendingUpserts) {
    const anchor = upsert.snapshot.candidate.anchor
    if (!isAnchorUnchangedForKeepAlive(db.getAnchorById(anchor.id), anchor)) {
      continue
    }
    const liveSameBranchRow =
      db
        .listTrunkTrackingForAnchor(anchor.id, repoIdentity.repoCommonDirKey)
        .find((row) => row.branchRef === trunkTarget.branchRef) ?? null
    if (
      (liveSameBranchRow?.trackingCommitSha ?? null) !==
      (upsert.snapshot.sameBranchRow?.trackingCommitSha ?? null)
    ) {
      continue
    }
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
        anchorId: anchor.id,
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
      // Silent background optimization: degrade cleanly on transient Git or SQLite failures.
    }
  }
}

export const keepAliveInlineChatAnchorsOnTrunk: InlineChatKeepAliveOnTrunkHook =
  createInlineChatTrunkKeepAliveHook()
