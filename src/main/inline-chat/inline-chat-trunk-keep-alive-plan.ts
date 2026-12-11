import { isValidGitCommitSha } from '../../shared/inline-chat/inline-chat-path-validation'
import {
  isGitCommitAncestor,
  type InlineChatGitCommandOptions
} from './inline-chat-anchor-git-commands'
import { MAX_TRUNK_TRACKING_ROWS_PER_ANCHOR_STORE } from './inline-chat-database-schema'
import type { InlineChatAnchorTrackingRecord } from './inline-chat-database-types'
import type { InlineChatKeepAliveCandidate } from './inline-chat-git-commit-candidates'
import type { MappedKeepAliveCoordinates } from './inline-chat-trunk-keep-alive-mapping'

export type CandidateTrackingSnapshot = {
  candidate: InlineChatKeepAliveCandidate
  existingRows: readonly InlineChatAnchorTrackingRecord[]
  sameBranchRow: InlineChatAnchorTrackingRecord | null
}

export type PendingKeepAliveUpsert = {
  snapshot: CandidateTrackingSnapshot
  mapped: MappedKeepAliveCoordinates
  needsEvictionPredicates: boolean
}

export type KeepAliveWritePlan = {
  touches: { anchorId: string; branchRef: string }[]
  pendingUpserts: PendingKeepAliveUpsert[]
  evictionShas: Set<string>
}

export const ancestorPairKey = (ancestorSha: string, descendantSha: string): string =>
  `${ancestorSha}\0${descendantSha}`

export function filterValidCommitCandidates(
  candidates: readonly InlineChatKeepAliveCandidate[]
): InlineChatKeepAliveCandidate[] {
  const seenAnchorIds = new Set<string>()
  const valid: InlineChatKeepAliveCandidate[] = []
  for (const candidate of candidates) {
    if (
      seenAnchorIds.has(candidate.anchor.id) ||
      candidate.anchor.anchorKind !== 'commit' ||
      candidate.resolvedStartLine < 1 ||
      candidate.resolvedEndLine < candidate.resolvedStartLine ||
      candidate.selectedReference.startLine < 1 ||
      candidate.selectedReference.endLine < candidate.selectedReference.startLine ||
      !isValidGitCommitSha(candidate.selectedReference.commitSha)
    ) {
      continue
    }
    seenAnchorIds.add(candidate.anchor.id)
    valid.push(candidate)
  }
  return valid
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
  const checked = await Promise.all(
    [...unique.entries()].map(async ([key, pair]) => ({
      key,
      isAncestor: await isGitCommitAncestor(
        repoRoot,
        pair.ancestorSha,
        pair.descendantSha,
        gitOptions
      )
    }))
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
  const touches: { anchorId: string; branchRef: string }[] = []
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
      touches.push({ anchorId: snapshot.candidate.anchor.id, branchRef: coveringRow.branchRef })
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
