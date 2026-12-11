import {
  computeConservativeLineDiffHunks,
  mapLineRangeThroughHunks,
  splitNormalizedLines,
  type ParsedUnifiedZeroDiff
} from '../../shared/inline-chat/git-hunk-line-mapper'
import type {
  InlineChatLineDiffHunk,
  InlineChatLineRange,
  InlineChatViewTarget,
  ResolvedInlineAnchorStatus
} from '../../shared/inline-chat/inline-chat-types'
import type { InlineChatTextReadResult } from './inline-chat-anchor-fingerprint'
import {
  buildGitBlobSpec,
  buildGitIndexBlobSpec,
  diffGitBlobsUnifiedZero,
  readDiskFileText,
  readGitBlobText,
  type GitBatchCheckEntry,
  type InlineChatGitCommandOptions
} from './inline-chat-anchor-git-commands'
import {
  buildResolvedInlineAnchor,
  projectInlineChatThreads,
  type ResolveInlineChatThreadProjector
} from './inline-chat-folder-anchor'
import {
  getExistingBlob,
  planCommitAnchorEvaluations,
  type InlineChatCommitAnchorWithCandidates,
  type InlineChatKeepAliveCandidate,
  type PendingCommitEvaluation,
  type ResolvedCommitAnchorEntry
} from './inline-chat-git-commit-candidates'
import type { InlineChatGitRepoIdentity } from './inline-chat-repo-identity'

type LiveProjectionResult = {
  liveSource: InlineChatTextReadResult | null
  identityMatch: boolean
  headLineCount: number
  hunks: InlineChatLineDiffHunk[] | null
}

async function loadLiveProjection(params: {
  repoRoot: string
  targetCommitSha: string
  lookupPath: string
  anchorFilePath: string
  targetBlobOid: string
  viewKind: 'index' | 'working-tree'
  batchMap: ReadonlyMap<string, GitBatchCheckEntry>
  gitOptions: InlineChatGitCommandOptions
}): Promise<LiveProjectionResult> {
  if (params.viewKind === 'index') {
    const indexBlob = getExistingBlob(params.batchMap, buildGitIndexBlobSpec(params.anchorFilePath))
    if (!indexBlob) {
      return {
        liveSource: { kind: 'missing' },
        identityMatch: false,
        headLineCount: 0,
        hunks: null
      }
    }
    if (indexBlob.oid === params.targetBlobOid) {
      return { liveSource: null, identityMatch: true, headLineCount: 0, hunks: [] }
    }
  }
  const [headBlob, liveSource] = await Promise.all([
    readGitBlobText(
      params.repoRoot,
      buildGitBlobSpec(params.targetCommitSha, params.lookupPath),
      params.gitOptions
    ),
    params.viewKind === 'index'
      ? readGitBlobText(
          params.repoRoot,
          buildGitIndexBlobSpec(params.anchorFilePath),
          params.gitOptions
        )
      : readDiskFileText(params.repoRoot, params.anchorFilePath, {
          wslDistro: params.gitOptions.wslDistro
        })
  ])
  if (headBlob.kind !== 'text' || liveSource.kind !== 'text') {
    return { liveSource, identityMatch: false, headLineCount: 0, hunks: null }
  }
  return {
    liveSource,
    identityMatch: false,
    headLineCount: splitNormalizedLines(headBlob.text).length,
    hunks: computeConservativeLineDiffHunks(headBlob.text, liveSource.text)
  }
}

function resolveCommitLevelRange(
  evaluation: PendingCommitEvaluation,
  diffResults: ReadonlyMap<string, ParsedUnifiedZeroDiff>
): { commitRange: InlineChatLineRange | null; status: ResolvedInlineAnchorStatus | null } {
  if (evaluation.immediateStatus) {
    return { commitRange: null, status: evaluation.immediateStatus }
  }
  if (evaluation.directCommitRange) {
    return { commitRange: evaluation.directCommitRange, status: null }
  }
  if (!evaluation.diffPairKey || !evaluation.selectedRef) {
    return { commitRange: null, status: { kind: 'unanchored', reason: 'modified-in-commit' } }
  }
  const parsed = diffResults.get(evaluation.diffPairKey)
  if (!parsed || parsed.kind === 'binary-diff') {
    return { commitRange: null, status: { kind: 'unanchored', reason: 'modified-in-commit' } }
  }
  const mapped = mapLineRangeThroughHunks(
    {
      startLine: evaluation.selectedRef.startLine,
      startCol: evaluation.entry.item.anchor.startCol,
      endLine: evaluation.selectedRef.endLine,
      endCol: evaluation.entry.item.anchor.endCol
    },
    parsed.hunks
  )
  if (mapped.kind !== 'anchored') {
    return { commitRange: null, status: { kind: 'unanchored', reason: 'modified-in-commit' } }
  }
  return { commitRange: mapped.range, status: null }
}

function finalizeCommitAnchorStatus(
  commitRange: InlineChatLineRange | null,
  status: ResolvedInlineAnchorStatus | null,
  viewKind: 'commit' | 'index' | 'working-tree',
  liveProjection: LiveProjectionResult | null
): ResolvedInlineAnchorStatus {
  if (status) {
    return status
  }
  if (!commitRange) {
    return { kind: 'unanchored', reason: 'modified-in-commit' }
  }
  if (viewKind === 'commit' || liveProjection?.identityMatch) {
    return {
      kind: 'anchored',
      currentStartLine: commitRange.startLine,
      currentStartCol: commitRange.startCol,
      currentEndLine: commitRange.endLine,
      currentEndCol: commitRange.endCol
    }
  }
  if (
    !liveProjection ||
    liveProjection.hunks === null ||
    commitRange.endLine > liveProjection.headLineCount
  ) {
    return { kind: 'unanchored', reason: 'modified-in-working-tree' }
  }
  const mapped = mapLineRangeThroughHunks(commitRange, liveProjection.hunks)
  return mapped.kind === 'anchored'
    ? {
        kind: 'anchored',
        currentStartLine: mapped.range.startLine,
        currentStartCol: mapped.range.startCol,
        currentEndLine: mapped.range.endLine,
        currentEndCol: mapped.range.endCol
      }
    : { kind: 'unanchored', reason: 'modified-in-working-tree' }
}

export async function resolveGitCommitAnchors(params: {
  repoIdentity: InlineChatGitRepoIdentity
  targetCommitSha: string | null
  anchorFilePath: string
  lookupPath: string
  knownPaths: ReadonlySet<string>
  viewTarget: Exclude<InlineChatViewTarget, { kind: 'folder' }>
  matchingCommitAnchors: readonly InlineChatCommitAnchorWithCandidates[]
  currentWorktreeIdentityKey: string | null
  gitOptions: InlineChatGitCommandOptions
  projectThread?: ResolveInlineChatThreadProjector
}): Promise<{
  entries: ResolvedCommitAnchorEntry[]
  keepAliveCandidates: InlineChatKeepAliveCandidate[]
  liveSourceRead: InlineChatTextReadResult | null
}> {
  if (params.matchingCommitAnchors.length === 0) {
    return { entries: [], keepAliveCandidates: [], liveSourceRead: null }
  }

  const { batchMap, targetBlob, queuedDiffs, pendingEvaluations } =
    await planCommitAnchorEvaluations({
      repoIdentity: params.repoIdentity,
      targetCommitSha: params.targetCommitSha,
      anchorFilePath: params.anchorFilePath,
      lookupPath: params.lookupPath,
      knownPaths: params.knownPaths,
      includeIndexSpec: params.viewTarget.kind === 'index',
      matchingCommitAnchors: params.matchingCommitAnchors,
      gitOptions: params.gitOptions
    })

  const diffResults = new Map<string, ParsedUnifiedZeroDiff>()
  if (queuedDiffs.size > 0) {
    const resolvedDiffs = await Promise.all(
      [...queuedDiffs.values()].map(async (item) => ({
        pairKey: item.pairKey,
        parsed: await diffGitBlobsUnifiedZero(
          params.repoIdentity.repoRoot,
          item.refSpec,
          item.targetSpec,
          {
            ...params.gitOptions,
            leftBlobOid: item.leftBlobOid,
            rightBlobOid: item.rightBlobOid
          }
        )
      }))
    )
    for (const item of resolvedDiffs) {
      diffResults.set(item.pairKey, item.parsed)
    }
  }

  const commitLevelResults = pendingEvaluations.map((evaluation) => {
    const { commitRange, status } = resolveCommitLevelRange(evaluation, diffResults)
    return { evaluation, commitRange, status }
  })

  let liveProjection: LiveProjectionResult | null = null
  if (
    (params.viewTarget.kind === 'index' || params.viewTarget.kind === 'working-tree') &&
    params.targetCommitSha !== null &&
    targetBlob !== null &&
    commitLevelResults.some((item) => item.commitRange !== null)
  ) {
    liveProjection = await loadLiveProjection({
      repoRoot: params.repoIdentity.repoRoot,
      targetCommitSha: params.targetCommitSha,
      lookupPath: params.lookupPath,
      anchorFilePath: params.anchorFilePath,
      targetBlobOid: targetBlob.oid,
      viewKind: params.viewTarget.kind,
      batchMap,
      gitOptions: params.gitOptions
    })
  }

  const keepAliveCandidates: InlineChatKeepAliveCandidate[] = []
  const entries: ResolvedCommitAnchorEntry[] = []
  for (const item of commitLevelResults) {
    const { anchor, threads: rawThreads } = item.evaluation.entry.item
    const threads = projectInlineChatThreads(
      rawThreads,
      params.currentWorktreeIdentityKey,
      params.projectThread
    )
    if (!threads) {
      continue
    }
    if (item.commitRange && item.evaluation.selectedRef) {
      keepAliveCandidates.push({
        anchor,
        existingTracking: item.evaluation.entry.item.tracking,
        resolvedFilePath: params.lookupPath,
        resolvedStartLine: item.commitRange.startLine,
        resolvedEndLine: item.commitRange.endLine,
        selectedReference: item.evaluation.selectedRef
      })
    }
    const finalStatus = finalizeCommitAnchorStatus(
      item.commitRange,
      item.status,
      params.viewTarget.kind,
      liveProjection
    )
    const isSameStoreCommitMissing =
      finalStatus.kind === 'unanchored' &&
      finalStatus.reason === 'commit-missing' &&
      anchor.repoCommonDirKey === params.repoIdentity.repoCommonDirKey
    entries.push({
      resolved: buildResolvedInlineAnchor(
        anchor,
        finalStatus,
        {
          isFromHistoricalCommit: item.evaluation.isFromHistoricalCommit,
          isAncestorCommit: item.evaluation.isAncestorCommit
        },
        threads
      ),
      isSameStoreCommitMissing
    })
  }

  return {
    entries,
    keepAliveCandidates,
    liveSourceRead: liveProjection?.liveSource ?? null
  }
}
