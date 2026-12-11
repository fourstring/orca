import { mapWithConcurrency } from '../../shared/concurrency/map-with-concurrency'
import {
  isValidGitCommitSha,
  isValidInlineChatRelativePath
} from '../../shared/inline-chat/inline-chat-path-validation'
import {
  isGitCommitAncestor,
  type InlineChatGitCommandOptions
} from './inline-chat-anchor-git-commands'
import { MAX_TRUNK_TRACKING_ROWS_PER_ANCHOR_STORE } from './inline-chat-database-schema'
import type { InlineChatAnchorTrackingRecord } from './inline-chat-database-types'
import type { InlineChatKeepAliveCandidate } from './inline-chat-git-commit-candidates'
import { KEEP_ALIVE_GIT_CONCURRENCY } from './inline-chat-trunk-eviction-predicates'
import type { MappedKeepAliveCoordinates } from './inline-chat-trunk-keep-alive-mapping'
import type { KeepAliveTrunkTarget } from './inline-chat-trunk-worktree-guard'

export type CandidateTrackingSnapshot = {
  candidate: InlineChatKeepAliveCandidate
  existingRows: readonly InlineChatAnchorTrackingRecord[]
  sameBranchRow: InlineChatAnchorTrackingRecord | null
}

export type PendingKeepAliveTouch = {
  snapshot: CandidateTrackingSnapshot
  branchRef: string
  expectedCommitSha: string
}

export type PendingKeepAliveUpsert = {
  snapshot: CandidateTrackingSnapshot
  mapped: MappedKeepAliveCoordinates
  needsEvictionPredicates: boolean
}

export type KeepAliveWritePlan = {
  touches: PendingKeepAliveTouch[]
  pendingUpserts: PendingKeepAliveUpsert[]
  evictionShas: Set<string>
}

export const ancestorPairKey = (ancestorSha: string, descendantSha: string): string =>
  `${ancestorSha}\0${descendantSha}`

function isValidLineBounds(startLine: number, endLine: number): boolean {
  return (
    Number.isInteger(startLine) &&
    Number.isInteger(endLine) &&
    startLine >= 1 &&
    endLine >= startLine
  )
}

export function filterValidCommitCandidates(
  candidates: readonly InlineChatKeepAliveCandidate[]
): InlineChatKeepAliveCandidate[] {
  const seenAnchorIds = new Set<string>()
  const valid: InlineChatKeepAliveCandidate[] = []
  for (const candidate of candidates) {
    if (
      seenAnchorIds.has(candidate.anchor.id) ||
      candidate.anchor.anchorKind !== 'commit' ||
      !isValidLineBounds(candidate.resolvedStartLine, candidate.resolvedEndLine) ||
      !isValidLineBounds(
        candidate.selectedReference.startLine,
        candidate.selectedReference.endLine
      ) ||
      !isValidGitCommitSha(candidate.selectedReference.commitSha) ||
      !isValidInlineChatRelativePath(candidate.resolvedFilePath) ||
      !isValidInlineChatRelativePath(candidate.selectedReference.filePath)
    ) {
      continue
    }
    seenAnchorIds.add(candidate.anchor.id)
    valid.push(candidate)
  }
  return valid
}

/**
 * Early steady-state no-op filter BEFORE running ancestry or blob-diff subprocesses:
 * skips candidates already anchored directly on `trunkTarget.commitSha` or already tracked at it.
 */
export function filterOutSteadyStateNoOps(
  snapshots: readonly CandidateTrackingSnapshot[],
  trunkTarget: KeepAliveTrunkTarget
): CandidateTrackingSnapshot[] {
  return snapshots.filter((snapshot) => {
    const { candidate, sameBranchRow } = snapshot
    if (candidate.anchor.originCommitSha === trunkTarget.commitSha) {
      return false
    }
    if (!sameBranchRow || sameBranchRow.trackingCommitSha !== trunkTarget.commitSha) {
      return true
    }
    if (trunkTarget.isDirectHead) {
      return !(
        sameBranchRow.trackingFilePath === candidate.resolvedFilePath &&
        sameBranchRow.trackingStartLine === candidate.resolvedStartLine &&
        sameBranchRow.trackingEndLine === candidate.resolvedEndLine
      )
    }
    // Non-direct merge-base commit is immutable; an existing row on this trunk ref at the exact same
    // commit SHA needs no repeat ancestry/diff probes on steady-state re-opens.
    return false
  })
}

export function collectKeepAliveAncestryPairs(
  snapshots: readonly CandidateTrackingSnapshot[],
  keepAliveCommitSha: string
): { ancestorSha: string; descendantSha: string }[] {
  const pairs: { ancestorSha: string; descendantSha: string }[] = []
  for (const snapshot of snapshots) {
    const originSha = snapshot.candidate.anchor.originCommitSha
    if (originSha) {
      pairs.push({ ancestorSha: originSha, descendantSha: keepAliveCommitSha })
    }
    if (snapshot.sameBranchRow && snapshot.sameBranchRow.trackingCommitSha !== keepAliveCommitSha) {
      pairs.push({
        ancestorSha: keepAliveCommitSha,
        descendantSha: snapshot.sameBranchRow.trackingCommitSha
      })
    }
    for (const row of snapshot.existingRows) {
      pairs.push({ ancestorSha: row.trackingCommitSha, descendantSha: keepAliveCommitSha })
    }
  }
  return pairs
}

export async function batchCheckKeepAliveAncestryPairs(
  repoRoot: string,
  pairs: readonly { ancestorSha: string; descendantSha: string }[],
  gitOptions: InlineChatGitCommandOptions
): Promise<Map<string, boolean>> {
  const unique = new Map<string, { ancestorSha: string; descendantSha: string }>()
  for (const pair of pairs) {
    if (isValidGitCommitSha(pair.ancestorSha) && isValidGitCommitSha(pair.descendantSha)) {
      unique.set(ancestorPairKey(pair.ancestorSha, pair.descendantSha), pair)
    }
  }
  const results = new Map<string, boolean>()
  if (unique.size === 0) {
    return results
  }
  const checked = await mapWithConcurrency(
    [...unique.entries()],
    KEEP_ALIVE_GIT_CONCURRENCY,
    async ([key, pair]) => ({
      key,
      isAncestor: await isGitCommitAncestor(
        repoRoot,
        pair.ancestorSha,
        pair.descendantSha,
        gitOptions
      )
    })
  )
  for (const entry of checked) {
    results.set(entry.key, entry.isAncestor)
  }
  return results
}

export function filterSnapshotsNeedingMapping(
  snapshots: readonly CandidateTrackingSnapshot[],
  keepAliveCommitSha: string,
  ancestryMap: ReadonlyMap<string, boolean>
): CandidateTrackingSnapshot[] {
  return snapshots.filter((snapshot) => {
    const originSha = snapshot.candidate.anchor.originCommitSha
    if (originSha && ancestryMap.get(ancestorPairKey(originSha, keepAliveCommitSha)) === true) {
      return false
    }
    if (
      snapshot.sameBranchRow &&
      snapshot.sameBranchRow.trackingCommitSha !== keepAliveCommitSha &&
      ancestryMap.get(
        ancestorPairKey(keepAliveCommitSha, snapshot.sameBranchRow.trackingCommitSha)
      ) === true
    ) {
      return false
    }
    return true
  })
}

function isExactSameTrackingCoords(
  row: InlineChatAnchorTrackingRecord,
  commitSha: string,
  mapped: MappedKeepAliveCoordinates
): boolean {
  return (
    row.trackingCommitSha === commitSha &&
    row.trackingFilePath === mapped.filePath &&
    row.trackingStartLine === mapped.startLine &&
    row.trackingEndLine === mapped.endLine
  )
}

function findCoveringTrackingRow(
  snapshot: CandidateTrackingSnapshot,
  keepAliveCommitSha: string,
  ancestryMap: ReadonlyMap<string, boolean>
): InlineChatAnchorTrackingRecord | null {
  const same = snapshot.sameBranchRow
  if (
    same &&
    same.trackingCommitSha !== keepAliveCommitSha &&
    ancestryMap.get(ancestorPairKey(same.trackingCommitSha, keepAliveCommitSha))
  ) {
    return same
  }
  for (const row of snapshot.existingRows) {
    if (
      row !== same &&
      ancestryMap.get(ancestorPairKey(row.trackingCommitSha, keepAliveCommitSha))
    ) {
      return row
    }
  }
  return null
}

/** Partition mapped candidates into no-ops, covering-row timestamp touches, and upserts. */
export function planKeepAliveWrites(
  candidatesToMap: readonly CandidateTrackingSnapshot[],
  mappedByAnchorId: ReadonlyMap<string, MappedKeepAliveCoordinates>,
  trunkBranchRef: string,
  keepAliveCommitSha: string,
  ancestryMap: ReadonlyMap<string, boolean>
): KeepAliveWritePlan {
  const touches: PendingKeepAliveTouch[] = []
  const pendingUpserts: PendingKeepAliveUpsert[] = []
  const evictionShas = new Set<string>()
  for (const snapshot of candidatesToMap) {
    const mapped = mappedByAnchorId.get(snapshot.candidate.anchor.id)
    if (!mapped) {
      continue
    }
    if (
      snapshot.sameBranchRow &&
      isExactSameTrackingCoords(snapshot.sameBranchRow, keepAliveCommitSha, mapped)
    ) {
      continue
    }
    const coveringRow = findCoveringTrackingRow(snapshot, keepAliveCommitSha, ancestryMap)
    if (coveringRow) {
      touches.push({
        snapshot,
        branchRef: coveringRow.branchRef,
        expectedCommitSha: coveringRow.trackingCommitSha
      })
      continue
    }
    const projectedCount = snapshot.existingRows.length + (snapshot.sameBranchRow ? 0 : 1)
    const needsEvictionPredicates = projectedCount > MAX_TRUNK_TRACKING_ROWS_PER_ANCHOR_STORE
    if (needsEvictionPredicates) {
      for (const row of snapshot.existingRows) {
        if (row.branchRef !== trunkBranchRef) {
          evictionShas.add(row.trackingCommitSha)
        }
      }
    }
    pendingUpserts.push({ snapshot, mapped, needsEvictionPredicates })
  }
  return { touches, pendingUpserts, evictionShas }
}
