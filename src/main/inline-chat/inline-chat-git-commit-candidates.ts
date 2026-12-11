import type {
  InlineChatLineRange,
  ResolvedInlineAnchor,
  ResolvedInlineAnchorStatus
} from '../../shared/inline-chat/inline-chat-types'
import {
  batchCheckGitObjects,
  buildGitBlobSpec,
  buildGitIndexBlobSpec,
  isGitCommitAncestor,
  type GitBatchCheckEntry,
  type InlineChatGitCommandOptions
} from './inline-chat-anchor-git-commands'
import type {
  InlineChatAnchorRecord,
  InlineChatAnchorTrackingRecord,
  InlineChatAnchorWithDetails
} from './inline-chat-database-types'
import type { InlineChatGitRepoIdentity } from './inline-chat-repo-identity'

export type InlineChatAnchorRefCandidate = {
  source: 'tracking' | 'origin'
  branchRef: string | null
  commitSha: string
  filePath: string
  startLine: number
  endLine: number
  updatedAt: number
}

export type InlineChatCommitAnchorWithCandidates = {
  item: InlineChatAnchorWithDetails
  candidates: readonly InlineChatAnchorRefCandidate[]
}

export type InlineChatKeepAliveCandidate = {
  anchor: InlineChatAnchorRecord
  existingTracking: readonly InlineChatAnchorTrackingRecord[]
  resolvedFilePath: string
  resolvedStartLine: number
  resolvedEndLine: number
  selectedReference: InlineChatAnchorRefCandidate
}

export type ResolvedCommitAnchorEntry = {
  resolved: ResolvedInlineAnchor
  isSameStoreCommitMissing: boolean
}

export type QueuedCommitDiff = {
  pairKey: string
  refSpec: string
  targetSpec: string
  leftBlobOid: string
  rightBlobOid: string
}

export type PendingCommitEvaluation = {
  entry: InlineChatCommitAnchorWithCandidates
  isFromHistoricalCommit: boolean
  isAncestorCommit: boolean
  immediateStatus: ResolvedInlineAnchorStatus | null
  selectedRef: InlineChatAnchorRefCandidate | null
  diffPairKey: string | null
  directCommitRange: InlineChatLineRange | null
}

export function isExistingCommit(
  batchMap: ReadonlyMap<string, GitBatchCheckEntry>,
  sha: string
): boolean {
  return batchMap.get(`${sha}^{commit}`)?.type === 'commit'
}

export function getExistingBlob(
  batchMap: ReadonlyMap<string, GitBatchCheckEntry>,
  spec: string
): { oid: string } | null {
  const entry = batchMap.get(spec)
  return entry?.exists && entry.type === 'blob' ? { oid: entry.oid } : null
}

/** Order candidate reference points: current branch tracking -> other store trackings -> origin. */
export function buildCommitAnchorCandidates(
  item: InlineChatAnchorWithDetails,
  currentBranchRef: string | null
): InlineChatAnchorRefCandidate[] {
  const candidates: InlineChatAnchorRefCandidate[] = []
  if (currentBranchRef) {
    const currentRow = item.tracking.find((row) => row.branchRef === currentBranchRef)
    if (currentRow) {
      candidates.push({
        source: 'tracking',
        branchRef: currentRow.branchRef,
        commitSha: currentRow.trackingCommitSha,
        filePath: currentRow.trackingFilePath,
        startLine: currentRow.trackingStartLine,
        endLine: currentRow.trackingEndLine,
        updatedAt: currentRow.updatedAt
      })
    }
  }
  for (const row of item.tracking) {
    if (currentBranchRef && row.branchRef === currentBranchRef) {
      continue
    }
    candidates.push({
      source: 'tracking',
      branchRef: row.branchRef,
      commitSha: row.trackingCommitSha,
      filePath: row.trackingFilePath,
      startLine: row.trackingStartLine,
      endLine: row.trackingEndLine,
      updatedAt: row.updatedAt
    })
  }
  if (item.anchor.originCommitSha) {
    candidates.push({
      source: 'origin',
      branchRef: null,
      commitSha: item.anchor.originCommitSha,
      filePath: item.anchor.anchorFilePath,
      startLine: item.anchor.startLine,
      endLine: item.anchor.endLine,
      updatedAt: item.anchor.createdAt
    })
  }
  return candidates
}

/** Run the single batched `cat-file --batch-check`, ancestry checks, and reference selection. */
export async function planCommitAnchorEvaluations(params: {
  repoIdentity: InlineChatGitRepoIdentity
  targetCommitSha: string | null
  anchorFilePath: string
  lookupPath: string
  knownPaths: ReadonlySet<string>
  includeIndexSpec: boolean
  matchingCommitAnchors: readonly InlineChatCommitAnchorWithCandidates[]
  gitOptions: InlineChatGitCommandOptions
}): Promise<{
  batchMap: Map<string, GitBatchCheckEntry>
  targetBlob: { oid: string } | null
  queuedDiffs: Map<string, QueuedCommitDiff>
  pendingEvaluations: PendingCommitEvaluation[]
}> {
  const { matchingCommitAnchors, repoIdentity, targetCommitSha, lookupPath, anchorFilePath } =
    params
  const specs: string[] = []
  const targetBlobSpec =
    targetCommitSha !== null ? buildGitBlobSpec(targetCommitSha, lookupPath) : null
  if (targetCommitSha !== null && targetBlobSpec !== null) {
    specs.push(`${targetCommitSha}^{commit}`, targetBlobSpec)
    if (params.includeIndexSpec) {
      specs.push(buildGitIndexBlobSpec(anchorFilePath))
    }
  }
  for (const entry of matchingCommitAnchors) {
    for (const candidate of entry.candidates) {
      specs.push(
        `${candidate.commitSha}^{commit}`,
        buildGitBlobSpec(candidate.commitSha, candidate.filePath)
      )
    }
  }

  const batchMap = await batchCheckGitObjects(repoIdentity.repoRoot, specs, params.gitOptions)
  const targetCommitExists = targetCommitSha !== null && isExistingCommit(batchMap, targetCommitSha)
  const targetBlob =
    targetCommitExists && targetBlobSpec !== null ? getExistingBlob(batchMap, targetBlobSpec) : null

  const existingCandidateShas = new Set<string>()
  if (targetCommitExists) {
    for (const entry of matchingCommitAnchors) {
      for (const candidate of entry.candidates) {
        if (isExistingCommit(batchMap, candidate.commitSha)) {
          existingCandidateShas.add(candidate.commitSha)
        }
      }
    }
  }

  const ancestorMap = new Map<string, boolean>()
  if (targetCommitSha !== null && existingCandidateShas.size > 0) {
    const checks = await Promise.all(
      [...existingCandidateShas].map(async (sha) => ({
        sha,
        isAncestor: await isGitCommitAncestor(
          repoIdentity.repoRoot,
          sha,
          targetCommitSha,
          params.gitOptions
        )
      }))
    )
    for (const check of checks) {
      ancestorMap.set(check.sha, check.isAncestor)
    }
  }

  const queuedDiffs = new Map<string, QueuedCommitDiff>()
  const pendingEvaluations: PendingCommitEvaluation[] = []

  for (const entry of matchingCommitAnchors) {
    const { anchor } = entry.item
    const isFromHistoricalCommit =
      anchor.originCommitSha !== null && anchor.originCommitSha !== targetCommitSha
    const anyCommitExists = entry.candidates.some((c) => isExistingCommit(batchMap, c.commitSha))
    const isAncestorCommit =
      targetCommitExists &&
      entry.candidates.some(
        (c) => isExistingCommit(batchMap, c.commitSha) && ancestorMap.get(c.commitSha) === true
      )

    if (!anyCommitExists) {
      pendingEvaluations.push({
        entry,
        isFromHistoricalCommit,
        isAncestorCommit: false,
        immediateStatus: { kind: 'unanchored', reason: 'commit-missing' },
        selectedRef: null,
        diffPairKey: null,
        directCommitRange: null
      })
      continue
    }
    if (!targetCommitExists || !targetBlob || targetCommitSha === null || targetBlobSpec === null) {
      pendingEvaluations.push({
        entry,
        isFromHistoricalCommit,
        isAncestorCommit,
        immediateStatus: { kind: 'unanchored', reason: 'deleted-in-commit' },
        selectedRef: null,
        diffPairKey: null,
        directCommitRange: null
      })
      continue
    }

    const existingCandidates = entry.candidates.filter(
      (c) =>
        isExistingCommit(batchMap, c.commitSha) &&
        getExistingBlob(batchMap, buildGitBlobSpec(c.commitSha, c.filePath)) !== null
    )
    if (existingCandidates.length === 0) {
      pendingEvaluations.push({
        entry,
        isFromHistoricalCommit,
        isAncestorCommit,
        immediateStatus: { kind: 'unanchored', reason: 'modified-in-commit' },
        selectedRef: null,
        diffPairKey: null,
        directCommitRange: null
      })
      continue
    }

    const knownPathCandidates = existingCandidates.filter((c) => params.knownPaths.has(c.filePath))
    const candidatePool = knownPathCandidates.length > 0 ? knownPathCandidates : existingCandidates
    const selectedRef =
      candidatePool.find((c) => ancestorMap.get(c.commitSha) === true) ?? candidatePool[0]
    const refSpec = buildGitBlobSpec(selectedRef.commitSha, selectedRef.filePath)
    const refBlob = getExistingBlob(batchMap, refSpec)
    if (!refBlob) {
      pendingEvaluations.push({
        entry,
        isFromHistoricalCommit,
        isAncestorCommit,
        immediateStatus: { kind: 'unanchored', reason: 'modified-in-commit' },
        selectedRef: null,
        diffPairKey: null,
        directCommitRange: null
      })
      continue
    }
    if (
      (selectedRef.commitSha === targetCommitSha && selectedRef.filePath === lookupPath) ||
      refBlob.oid === targetBlob.oid
    ) {
      pendingEvaluations.push({
        entry,
        isFromHistoricalCommit,
        isAncestorCommit,
        immediateStatus: null,
        selectedRef,
        diffPairKey: null,
        directCommitRange: {
          startLine: selectedRef.startLine,
          startCol: anchor.startCol,
          endLine: selectedRef.endLine,
          endCol: anchor.endCol
        }
      })
      continue
    }

    const pairKey = `${refBlob.oid}\0${targetBlob.oid}`
    if (!queuedDiffs.has(pairKey)) {
      queuedDiffs.set(pairKey, {
        pairKey,
        refSpec,
        targetSpec: targetBlobSpec,
        leftBlobOid: refBlob.oid,
        rightBlobOid: targetBlob.oid
      })
    }
    pendingEvaluations.push({
      entry,
      isFromHistoricalCommit,
      isAncestorCommit,
      immediateStatus: null,
      selectedRef,
      diffPairKey: pairKey,
      directCommitRange: null
    })
  }

  return { batchMap, targetBlob, queuedDiffs, pendingEvaluations }
}
