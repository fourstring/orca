import {
  reverseMapLineRangeBetweenTexts,
  reverseMapLineRangeThroughHunks,
  splitNormalizedLines
} from '../../shared/inline-chat/git-hunk-line-mapper'
import type {
  InlineChatAnchorKind,
  InlineChatDirtyBufferPayload,
  InlineChatLineRange,
  InlineChatUncommittedSource,
  InlineChatUncommittedState,
  InlineChatViewTarget
} from '../../shared/inline-chat/inline-chat-types'
import {
  computeFingerprintFromSelectedLines,
  computeSelectedLinesFingerprint,
  hasLossyReplacementChar,
  normalizedLinesMatch,
  type InlineChatSelectedLinesFingerprint,
  type InlineChatTextReadResult
} from './inline-chat-anchor-fingerprint'
import {
  buildGitBlobSpec,
  readCommitMetadata,
  readDiskFileText,
  readGitBlobText,
  type InlineChatGitCommandOptions
} from './inline-chat-anchor-git-commands'
import type {
  InlineChatFolderRepoIdentity,
  InlineChatGitRepoIdentity
} from './inline-chat-repo-identity'

export type ClassifyInlineChatAnchorInput = {
  repoIdentity: InlineChatGitRepoIdentity | InlineChatFolderRepoIdentity
  filePath: string
  workspaceRoot?: string
  platform?: NodeJS.Platform
  viewTarget: InlineChatViewTarget
  range: InlineChatLineRange
  selectedRawText: string
  ownerWorktreeKey?: string | null
  dirtyBuffer?: InlineChatDirtyBufferPayload
  selectedVisibleText?: string | null
  visibleTextOccurrence?: number | null
  mdBlockStartLine?: number | null
  mdBlockEndLine?: number | null
}

export type ClassifiedInlineChatAnchor = {
  repoCommonDirKey: string
  remoteKeys: string[]
  anchorKind: InlineChatAnchorKind
  uncommittedState: InlineChatUncommittedState
  uncommittedSource: InlineChatUncommittedSource | null
  originCommitSha: string | null
  originCommitSubject: string | null
  originCommitTimestamp: number | null
  baseCommitSha: string | null
  ownerWorktreeKey: string | null
  anchorFilePath: string
  startLine: number
  startCol: number
  endLine: number
  endCol: number
  selectedRawText: string
  selectedVisibleText: string | null
  visibleTextOccurrence: number | null
  mdBlockStartLine: number | null
  mdBlockEndLine: number | null
  selectedLinesSha256: string
  contextBefore: string
  contextAfter: string
}

export function buildAnchorSharedFields(
  input: ClassifyInlineChatAnchorInput,
  anchorFilePath: string,
  range: InlineChatLineRange,
  fingerprint: InlineChatSelectedLinesFingerprint
) {
  return {
    repoCommonDirKey: input.repoIdentity.repoCommonDirKey,
    anchorFilePath,
    startLine: range.startLine,
    startCol: range.startCol,
    endLine: range.endLine,
    endCol: range.endCol,
    selectedRawText: input.selectedRawText,
    selectedVisibleText: input.selectedVisibleText ?? null,
    visibleTextOccurrence: input.visibleTextOccurrence ?? null,
    mdBlockStartLine: input.mdBlockStartLine ?? null,
    mdBlockEndLine: input.mdBlockEndLine ?? null,
    selectedLinesSha256: fingerprint.selectedLinesSha256,
    contextBefore: fingerprint.contextBefore,
    contextAfter: fingerprint.contextAfter
  }
}

export function buildCommitClassification(
  input: ClassifyInlineChatAnchorInput,
  anchorFilePath: string,
  range: InlineChatLineRange,
  fingerprint: InlineChatSelectedLinesFingerprint,
  commitMeta: { sha: string; subject: string; timestamp: number }
): ClassifiedInlineChatAnchor {
  return {
    ...buildAnchorSharedFields(input, anchorFilePath, range, fingerprint),
    remoteKeys: [...input.repoIdentity.remoteKeys],
    anchorKind: 'commit',
    uncommittedState: 'active',
    uncommittedSource: null,
    originCommitSha: commitMeta.sha,
    originCommitSubject: commitMeta.subject,
    originCommitTimestamp: commitMeta.timestamp,
    baseCommitSha: null,
    ownerWorktreeKey: null
  }
}

export function buildUncommittedClassification(
  input: ClassifyInlineChatAnchorInput,
  anchorFilePath: string,
  source: InlineChatUncommittedSource,
  baseCommitSha: string | null,
  fingerprint: InlineChatSelectedLinesFingerprint
): ClassifiedInlineChatAnchor {
  return {
    ...buildAnchorSharedFields(input, anchorFilePath, input.range, fingerprint),
    remoteKeys: [...input.repoIdentity.remoteKeys],
    anchorKind: 'uncommitted',
    uncommittedState: 'active',
    uncommittedSource: source,
    originCommitSha: null,
    originCommitSubject: null,
    originCommitTimestamp: null,
    baseCommitSha,
    ownerWorktreeKey: input.ownerWorktreeKey ?? null
  }
}

export function extractReadableText(
  result: InlineChatTextReadResult,
  description: string
): { text: string; lossless: boolean } {
  if (result.kind === 'missing') {
    throw new Error(`${description} not found`)
  }
  if (result.kind === 'lossy-or-binary') {
    if (result.invalidUtf8) {
      throw new Error(`${description} is binary or not valid UTF-8`)
    }
    return { text: result.fallbackText, lossless: false }
  }
  return { text: result.text, lossless: true }
}

/**
 * Two-stage reverse mapping for oversized dirty buffers sent as compact hunks:
 * unsaved buffer -> disk file (via dirty hunks) -> HEAD blob (via conservative diff).
 */
export async function classifyWorkingTreeWithHunks(
  input: ClassifyInlineChatAnchorInput,
  repoIdentity: InlineChatGitRepoIdentity,
  anchorFilePath: string,
  headSha: string | null,
  dirtyBuffer: Extract<InlineChatDirtyBufferPayload, { kind: 'hunks' }>,
  gitOptions: InlineChatGitCommandOptions
): Promise<ClassifiedInlineChatAnchor> {
  const fallbackFp = computeFingerprintFromSelectedLines(
    dirtyBuffer.selectedLines,
    dirtyBuffer.contextBefore,
    dirtyBuffer.contextAfter
  )
  const hasLossyDirty =
    dirtyBuffer.selectedLines.some(hasLossyReplacementChar) ||
    hasLossyReplacementChar(dirtyBuffer.contextBefore) ||
    hasLossyReplacementChar(dirtyBuffer.contextAfter)
  if (hasLossyDirty || headSha === null) {
    return buildUncommittedClassification(
      input,
      anchorFilePath,
      'working-tree',
      headSha,
      fallbackFp
    )
  }
  const diskMapping = reverseMapLineRangeThroughHunks(input.range, dirtyBuffer.hunks)
  if (diskMapping.kind !== 'anchored') {
    return buildUncommittedClassification(
      input,
      anchorFilePath,
      'working-tree',
      headSha,
      fallbackFp
    )
  }
  const [headBlob, diskResult] = await Promise.all([
    readGitBlobText(repoIdentity.repoRoot, buildGitBlobSpec(headSha, anchorFilePath), gitOptions),
    readDiskFileText(repoIdentity.repoRoot, anchorFilePath, {
      ...(repoIdentity.wslDistro ? { wslDistro: repoIdentity.wslDistro } : {}),
      ...(input.platform ? { platform: input.platform } : {})
    })
  ])
  if (diskResult.kind === 'lossy-or-binary' && diskResult.invalidUtf8) {
    throw new Error(`Working-tree file ${anchorFilePath} is binary or not valid UTF-8`)
  }
  if (headBlob.kind !== 'text' || diskResult.kind !== 'text') {
    return buildUncommittedClassification(
      input,
      anchorFilePath,
      'working-tree',
      headSha,
      fallbackFp
    )
  }
  const diskLines = splitNormalizedLines(diskResult.text)
  const diskFp = computeSelectedLinesFingerprint(
    diskLines,
    diskMapping.range.startLine,
    diskMapping.range.endLine
  )
  if (!diskFp || !normalizedLinesMatch(diskFp.selectedLines, fallbackFp.selectedLines)) {
    return buildUncommittedClassification(
      input,
      anchorFilePath,
      'working-tree',
      headSha,
      fallbackFp
    )
  }
  const headMapping = reverseMapLineRangeBetweenTexts(
    headBlob.text,
    diskResult.text,
    diskMapping.range
  )
  if (headMapping.kind !== 'anchored') {
    return buildUncommittedClassification(
      input,
      anchorFilePath,
      'working-tree',
      headSha,
      fallbackFp
    )
  }
  const headLines = splitNormalizedLines(headBlob.text)
  const headFp = computeSelectedLinesFingerprint(
    headLines,
    headMapping.range.startLine,
    headMapping.range.endLine
  )
  if (!headFp || !normalizedLinesMatch(headFp.selectedLines, fallbackFp.selectedLines)) {
    return buildUncommittedClassification(
      input,
      anchorFilePath,
      'working-tree',
      headSha,
      fallbackFp
    )
  }
  const commitMeta = await readCommitMetadata(repoIdentity.repoRoot, headSha, gitOptions)
  if (!commitMeta) {
    return buildUncommittedClassification(
      input,
      anchorFilePath,
      'working-tree',
      headSha,
      fallbackFp
    )
  }
  return buildCommitClassification(input, anchorFilePath, headMapping.range, headFp, commitMeta)
}
