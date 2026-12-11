import {
  mapLineRangeThroughHunks,
  type ParsedUnifiedZeroDiff
} from '../../shared/inline-chat/git-hunk-line-mapper'
import type { InlineChatLineRange } from '../../shared/inline-chat/inline-chat-types'
import {
  batchCheckGitObjects,
  buildGitBlobSpec,
  diffGitBlobsUnifiedZero,
  type InlineChatGitCommandOptions
} from './inline-chat-anchor-git-commands'
import {
  getExistingBlob,
  type InlineChatKeepAliveCandidate
} from './inline-chat-git-commit-candidates'

export type MappedKeepAliveCoordinates = {
  filePath: string
  startLine: number
  endLine: number
}

type QueuedBlobDiff = {
  pairKey: string
  leftSpec: string
  rightSpec: string
  leftBlobOid: string
  rightBlobOid: string
}

type PlannedCandidateMapping = {
  candidate: InlineChatKeepAliveCandidate
  refBlobOid: string
  keepAlivePath: string
  keepAliveBlobOid: string
  targetBlobOid: string
  refToKeepAlivePairKey: string | null
  keepAliveToTargetPairKey: string | null
}

function mapThroughPair(
  range: InlineChatLineRange,
  pairKey: string | null,
  diffResults: ReadonlyMap<string, ParsedUnifiedZeroDiff>
): InlineChatLineRange | null {
  if (pairKey === null) {
    return range
  }
  const parsed = diffResults.get(pairKey)
  if (!parsed || parsed.kind !== 'text') {
    return null
  }
  const mapped = mapLineRangeThroughHunks(range, parsed.hunks)
  return mapped.kind === 'anchored' ? mapped.range : null
}

function queueDiffIfNeeded(
  queuedDiffs: Map<string, QueuedBlobDiff>,
  leftSpec: string,
  rightSpec: string,
  leftBlobOid: string,
  rightBlobOid: string
): string | null {
  if (leftBlobOid === rightBlobOid) {
    return null
  }
  const pairKey = `${leftBlobOid}\0${rightBlobOid}`
  if (!queuedDiffs.has(pairKey)) {
    queuedDiffs.set(pairKey, { pairKey, leftSpec, rightSpec, leftBlobOid, rightBlobOid })
  }
  return pairKey
}

/**
 * Verify and map keep-alive candidates onto `keepAliveCommitSha` via real `git diff -U0` + hunk mapping.
 * When `keepAliveCommitSha !== targetCommitSha`, also verifies `keepAliveCommitSha -> targetCommitSha`
 * reproduces the candidate's resolved range on `targetCommitSha`.
 */
export async function mapKeepAliveCandidatesToCommit(params: {
  repoRoot: string
  targetCommitSha: string
  keepAliveCommitSha: string
  candidates: readonly InlineChatKeepAliveCandidate[]
  gitOptions: InlineChatGitCommandOptions
}): Promise<Map<string, MappedKeepAliveCoordinates>> {
  const mappedResults = new Map<string, MappedKeepAliveCoordinates>()
  if (params.candidates.length === 0) {
    return mappedResults
  }

  const isDirectHead = params.keepAliveCommitSha === params.targetCommitSha
  const specs: string[] = []
  for (const candidate of params.candidates) {
    const refSpec = buildGitBlobSpec(
      candidate.selectedReference.commitSha,
      candidate.selectedReference.filePath
    )
    const targetSpec = buildGitBlobSpec(params.targetCommitSha, candidate.resolvedFilePath)
    specs.push(refSpec, targetSpec)
    if (!isDirectHead) {
      specs.push(buildGitBlobSpec(params.keepAliveCommitSha, candidate.resolvedFilePath))
      if (candidate.selectedReference.filePath !== candidate.resolvedFilePath) {
        specs.push(
          buildGitBlobSpec(params.keepAliveCommitSha, candidate.selectedReference.filePath)
        )
      }
    }
  }

  const batchMap = await batchCheckGitObjects(params.repoRoot, specs, params.gitOptions)
  const queuedDiffs = new Map<string, QueuedBlobDiff>()
  const planned: PlannedCandidateMapping[] = []

  for (const candidate of params.candidates) {
    const ref = candidate.selectedReference
    const refSpec = buildGitBlobSpec(ref.commitSha, ref.filePath)
    const targetSpec = buildGitBlobSpec(params.targetCommitSha, candidate.resolvedFilePath)
    const refBlob = getExistingBlob(batchMap, refSpec)
    const targetBlob = getExistingBlob(batchMap, targetSpec)
    if (!refBlob || !targetBlob) {
      continue
    }

    let keepAlivePath: string
    let keepAliveSpec: string
    let keepAliveBlob: { oid: string } | null
    if (isDirectHead) {
      keepAlivePath = candidate.resolvedFilePath
      keepAliveSpec = targetSpec
      keepAliveBlob = targetBlob
    } else {
      const primarySpec = buildGitBlobSpec(params.keepAliveCommitSha, candidate.resolvedFilePath)
      const primaryBlob = getExistingBlob(batchMap, primarySpec)
      if (primaryBlob) {
        keepAlivePath = candidate.resolvedFilePath
        keepAliveSpec = primarySpec
        keepAliveBlob = primaryBlob
      } else if (ref.filePath !== candidate.resolvedFilePath) {
        const fallbackSpec = buildGitBlobSpec(params.keepAliveCommitSha, ref.filePath)
        keepAlivePath = ref.filePath
        keepAliveSpec = fallbackSpec
        keepAliveBlob = getExistingBlob(batchMap, fallbackSpec)
      } else {
        keepAlivePath = candidate.resolvedFilePath
        keepAliveSpec = primarySpec
        keepAliveBlob = null
      }
    }

    if (!keepAliveBlob) {
      continue
    }

    const refToKeepAlivePairKey =
      ref.commitSha === params.keepAliveCommitSha && ref.filePath === keepAlivePath
        ? null
        : queueDiffIfNeeded(queuedDiffs, refSpec, keepAliveSpec, refBlob.oid, keepAliveBlob.oid)
    const keepAliveToTargetPairKey = isDirectHead
      ? null
      : queueDiffIfNeeded(queuedDiffs, keepAliveSpec, targetSpec, keepAliveBlob.oid, targetBlob.oid)

    planned.push({
      candidate,
      refBlobOid: refBlob.oid,
      keepAlivePath,
      keepAliveBlobOid: keepAliveBlob.oid,
      targetBlobOid: targetBlob.oid,
      refToKeepAlivePairKey,
      keepAliveToTargetPairKey
    })
  }

  const diffResults = new Map<string, ParsedUnifiedZeroDiff>()
  if (queuedDiffs.size > 0) {
    const resolved = await Promise.all(
      [...queuedDiffs.values()].map(async (item) => ({
        pairKey: item.pairKey,
        parsed: await diffGitBlobsUnifiedZero(params.repoRoot, item.leftSpec, item.rightSpec, {
          ...params.gitOptions,
          leftBlobOid: item.leftBlobOid,
          rightBlobOid: item.rightBlobOid
        })
      }))
    )
    for (const item of resolved) {
      diffResults.set(item.pairKey, item.parsed)
    }
  }

  for (const item of planned) {
    const { candidate } = item
    const refRange: InlineChatLineRange = {
      startLine: candidate.selectedReference.startLine,
      startCol: candidate.anchor.startCol,
      endLine: candidate.selectedReference.endLine,
      endCol: candidate.anchor.endCol
    }
    const mappedAtKeepAlive = mapThroughPair(refRange, item.refToKeepAlivePairKey, diffResults)
    if (
      !mappedAtKeepAlive ||
      mappedAtKeepAlive.startLine < 1 ||
      mappedAtKeepAlive.endLine < mappedAtKeepAlive.startLine
    ) {
      continue
    }
    const verifiedAtTarget = isDirectHead
      ? mappedAtKeepAlive
      : mapThroughPair(mappedAtKeepAlive, item.keepAliveToTargetPairKey, diffResults)
    if (
      !verifiedAtTarget ||
      verifiedAtTarget.startLine !== candidate.resolvedStartLine ||
      verifiedAtTarget.endLine !== candidate.resolvedEndLine
    ) {
      continue
    }
    mappedResults.set(candidate.anchor.id, {
      filePath: item.keepAlivePath,
      startLine: mappedAtKeepAlive.startLine,
      endLine: mappedAtKeepAlive.endLine
    })
  }

  return mappedResults
}
