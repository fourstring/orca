import { mapWithConcurrency } from '../../shared/concurrency/map-with-concurrency'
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
import { KEEP_ALIVE_GIT_CONCURRENCY } from './inline-chat-trunk-eviction-predicates'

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

type KeepAlivePathAttempt = {
  keepAlivePath: string
  refToKeepAlivePairKey: string | null
  keepAliveToTargetPairKey: string | null
}

type PlannedCandidateMapping = {
  candidate: InlineChatKeepAliveCandidate
  attempts: KeepAlivePathAttempt[]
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

function buildPathAttempt(params: {
  queuedDiffs: Map<string, QueuedBlobDiff>
  refCommitSha: string
  refFilePath: string
  refSpec: string
  refBlobOid: string
  keepAliveCommitSha: string
  keepAlivePath: string
  keepAliveSpec: string
  keepAliveBlobOid: string
  targetSpec: string
  targetBlobOid: string
  isDirectHead: boolean
}): KeepAlivePathAttempt {
  const refToKeepAlivePairKey =
    params.refCommitSha === params.keepAliveCommitSha && params.refFilePath === params.keepAlivePath
      ? null
      : queueDiffIfNeeded(
          params.queuedDiffs,
          params.refSpec,
          params.keepAliveSpec,
          params.refBlobOid,
          params.keepAliveBlobOid
        )
  const keepAliveToTargetPairKey = params.isDirectHead
    ? null
    : queueDiffIfNeeded(
        params.queuedDiffs,
        params.keepAliveSpec,
        params.targetSpec,
        params.keepAliveBlobOid,
        params.targetBlobOid
      )
  return {
    keepAlivePath: params.keepAlivePath,
    refToKeepAlivePairKey,
    keepAliveToTargetPairKey
  }
}

/**
 * Verify and map keep-alive candidates onto `keepAliveCommitSha` via real `git diff -U0` + hunk mapping.
 * When `keepAliveCommitSha !== targetCommitSha`, tries `resolvedFilePath` first and falls back to
 * `selectedReference.filePath` if a colliding file at `resolvedFilePath` fails verification.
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

    const attempts: KeepAlivePathAttempt[] = []
    if (isDirectHead) {
      attempts.push(
        buildPathAttempt({
          queuedDiffs,
          refCommitSha: ref.commitSha,
          refFilePath: ref.filePath,
          refSpec,
          refBlobOid: refBlob.oid,
          keepAliveCommitSha: params.keepAliveCommitSha,
          keepAlivePath: candidate.resolvedFilePath,
          keepAliveSpec: targetSpec,
          keepAliveBlobOid: targetBlob.oid,
          targetSpec,
          targetBlobOid: targetBlob.oid,
          isDirectHead: true
        })
      )
    } else {
      const candidatePaths =
        ref.filePath !== candidate.resolvedFilePath
          ? [candidate.resolvedFilePath, ref.filePath]
          : [candidate.resolvedFilePath]
      for (const keepAlivePath of candidatePaths) {
        const keepAliveSpec = buildGitBlobSpec(params.keepAliveCommitSha, keepAlivePath)
        const keepAliveBlob = getExistingBlob(batchMap, keepAliveSpec)
        if (!keepAliveBlob) {
          continue
        }
        attempts.push(
          buildPathAttempt({
            queuedDiffs,
            refCommitSha: ref.commitSha,
            refFilePath: ref.filePath,
            refSpec,
            refBlobOid: refBlob.oid,
            keepAliveCommitSha: params.keepAliveCommitSha,
            keepAlivePath,
            keepAliveSpec,
            keepAliveBlobOid: keepAliveBlob.oid,
            targetSpec,
            targetBlobOid: targetBlob.oid,
            isDirectHead: false
          })
        )
      }
    }

    if (attempts.length > 0) {
      planned.push({ candidate, attempts })
    }
  }

  const diffResults = new Map<string, ParsedUnifiedZeroDiff>()
  if (queuedDiffs.size > 0) {
    const resolved = await mapWithConcurrency(
      [...queuedDiffs.values()],
      KEEP_ALIVE_GIT_CONCURRENCY,
      async (item) => ({
        pairKey: item.pairKey,
        parsed: await diffGitBlobsUnifiedZero(params.repoRoot, item.leftSpec, item.rightSpec, {
          ...params.gitOptions,
          leftBlobOid: item.leftBlobOid,
          rightBlobOid: item.rightBlobOid
        })
      })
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
    for (const attempt of item.attempts) {
      const mappedAtKeepAlive = mapThroughPair(refRange, attempt.refToKeepAlivePairKey, diffResults)
      if (
        !mappedAtKeepAlive ||
        mappedAtKeepAlive.startLine < 1 ||
        mappedAtKeepAlive.endLine < mappedAtKeepAlive.startLine
      ) {
        continue
      }
      const verifiedAtTarget = isDirectHead
        ? mappedAtKeepAlive
        : mapThroughPair(mappedAtKeepAlive, attempt.keepAliveToTargetPairKey, diffResults)
      if (
        !verifiedAtTarget ||
        verifiedAtTarget.startLine !== candidate.resolvedStartLine ||
        verifiedAtTarget.endLine !== candidate.resolvedEndLine
      ) {
        continue
      }
      mappedResults.set(candidate.anchor.id, {
        filePath: attempt.keepAlivePath,
        startLine: mappedAtKeepAlive.startLine,
        endLine: mappedAtKeepAlive.endLine
      })
      break
    }
  }

  return mappedResults
}
