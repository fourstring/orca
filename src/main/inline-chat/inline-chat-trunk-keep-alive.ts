import { isValidGitCommitSha } from '../../shared/inline-chat/inline-chat-path-validation'
import type {
  InlineChatKeepAliveOnTrunkContext,
  InlineChatKeepAliveOnTrunkHook
} from './inline-chat-anchor-resolver-hooks'
import type {
  InlineChatAnchorRecord,
  InlineChatAnchorTrackingRecord,
  TrunkTrackingAnchorGuard
} from './inline-chat-database-types'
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

function buildTrunkTrackingGuard(
  anchor: InlineChatAnchorRecord,
  expectedSameBranchCommitSha: string | null
): TrunkTrackingAnchorGuard {
  return {
    expectedDedupKey: anchor.dedupKey,
    expectedReanchoredHistoryJson: anchor.reanchoredHistoryJson,
    expectedOriginCommitSha: anchor.originCommitSha,
    expectedAnchorFilePath: anchor.anchorFilePath,
    expectedStartLine: anchor.startLine,
    expectedEndLine: anchor.endLine,
    expectedSameBranchCommitSha
  }
}

const KEEP_ALIVE_TRACKING_BATCH_SIZE = 100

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

  // Candidates already anchored on `trunkTarget.commitSha` are always steady-state no-ops.
  const candidatesToQuery = validCandidates.filter(
    (candidate) => candidate.anchor.originCommitSha !== trunkTarget.commitSha
  )
  if (candidatesToQuery.length === 0) {
    return
  }

  // Sequential batched reads keep background fan-out to at most 1 queued worker call regardless of candidate count.
  const rowsByAnchorId = new Map<string, InlineChatAnchorTrackingRecord[]>()
  for (let start = 0; start < candidatesToQuery.length; start += KEEP_ALIVE_TRACKING_BATCH_SIZE) {
    if (!db.isOpen() || db.readOnly) {
      return
    }
    if (gitOptions.signal?.aborted) {
      throw gitOptions.signal.reason ?? new Error('Aborted')
    }
    const batchAnchorIds = candidatesToQuery
      .slice(start, start + KEEP_ALIVE_TRACKING_BATCH_SIZE)
      .map((candidate) => candidate.anchor.id)
    const batchRows = await db.listTrunkTrackingForAnchors(
      batchAnchorIds,
      repoIdentity.repoCommonDirKey
    )
    for (const row of batchRows) {
      const list = rowsByAnchorId.get(row.anchorId)
      if (list) {
        list.push(row)
      } else {
        rowsByAnchorId.set(row.anchorId, [row])
      }
    }
  }

  const snapshots: CandidateTrackingSnapshot[] = candidatesToQuery.map((candidate) => {
    const existingRows = rowsByAnchorId.get(candidate.anchor.id) ?? []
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

  // Guarded atomic write phase inside SQLite BEGIN IMMEDIATE: re-validates anchor identity and
  // tracking row atomically so mid-async reanchors or concurrent newer worktree writes are never poisoned.
  for (const touch of touches) {
    if (!db.isOpen() || db.readOnly) {
      return
    }
    const anchor = touch.snapshot.candidate.anchor
    await db.touchTrunkTracking(
      anchor.id,
      repoIdentity.repoCommonDirKey,
      touch.branchRef,
      timestamp,
      buildTrunkTrackingGuard(anchor, touch.expectedCommitSha)
    )
  }

  for (const upsert of pendingUpserts) {
    if (!db.isOpen() || db.readOnly) {
      return
    }
    const anchor = upsert.snapshot.candidate.anchor
    const predicates =
      upsert.needsEvictionPredicates && evaluatedEviction
        ? buildAnchorEvictionPredicates(
            upsert.snapshot.existingRows,
            trunkTarget.branchRef,
            evaluatedEviction
          )
        : EMPTY_EVICTION_PREDICATES
    await db.upsertTrunkTracking(
      {
        anchorId: anchor.id,
        repoCommonDirKey: repoIdentity.repoCommonDirKey,
        branchRef: trunkTarget.branchRef,
        trackingCommitSha: trunkTarget.commitSha,
        trackingFilePath: upsert.mapped.filePath,
        trackingStartLine: upsert.mapped.startLine,
        trackingEndLine: upsert.mapped.endLine,
        guard: buildTrunkTrackingGuard(
          anchor,
          upsert.snapshot.sameBranchRow?.trackingCommitSha ?? null
        ),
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
