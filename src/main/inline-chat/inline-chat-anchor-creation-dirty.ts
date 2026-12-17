import {
  mapLineRangeThroughHunks,
  reverseMapLineRangeBetweenTexts,
  reverseMapLineRangeThroughHunks,
  splitNormalizedLines
} from '../../shared/inline-chat/git-hunk-line-mapper'
import type {
  InlineChatAnchorKind,
  InlineChatDirtyBufferPayload,
  InlineChatLineDiffHunk,
  InlineChatLineRange,
  InlineChatUncommittedSource,
  InlineChatUncommittedState,
  InlineChatViewTarget
} from '../../shared/inline-chat/inline-chat-types'
import {
  computeFingerprintFromSelectedLines,
  computeSelectedLinesFingerprint,
  hasLossyReplacementChar,
  INLINE_CHAT_CONTEXT_LINE_COUNT,
  normalizedLinesMatch,
  type InlineChatSelectedLinesFingerprint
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
  expectedContentSha256?: string
  expectedIndexOid?: string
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

function lineRangeAt(line: number): InlineChatLineRange {
  return { startLine: line, startCol: 1, endLine: line, endCol: 1 }
}

function verifyContextLinesAgainstDisk(
  diskLines: readonly string[],
  bufferStartLine: number,
  expectedLines: readonly string[],
  hunks: readonly InlineChatLineDiffHunk[]
): boolean {
  for (let offset = 0; offset < expectedLines.length; offset += 1) {
    const mapped = reverseMapLineRangeThroughHunks(lineRangeAt(bufferStartLine + offset), hunks)
    if (mapped.kind === 'anchored') {
      const diskLine = mapped.range.startLine
      if (diskLine > diskLines.length || diskLines[diskLine - 1] !== expectedLines[offset]) {
        return false
      }
    }
  }
  return true
}

/** Verify every untouched context line in the 3-line before/after windows matches the disk file. */
function matchesDiskWindowContext(
  diskLines: readonly string[],
  bufferRange: InlineChatLineRange,
  diskRange: InlineChatLineRange,
  hunks: readonly InlineChatLineDiffHunk[],
  expectedBefore: string,
  expectedAfter: string
): boolean {
  const beforeCount = Math.min(INLINE_CHAT_CONTEXT_LINE_COUNT, bufferRange.startLine - 1)
  if (beforeCount === 0) {
    if (
      expectedBefore.length > 0 ||
      (diskRange.startLine > 1 &&
        mapLineRangeThroughHunks(lineRangeAt(diskRange.startLine - 1), hunks).kind === 'anchored')
    ) {
      return false
    }
  } else {
    const beforeLines = expectedBefore.split('\n')
    if (
      beforeLines.length !== beforeCount ||
      !verifyContextLinesAgainstDisk(
        diskLines,
        bufferRange.startLine - beforeCount,
        beforeLines,
        hunks
      )
    ) {
      return false
    }
  }
  if (expectedAfter.length === 0) {
    const beyond = reverseMapLineRangeThroughHunks(lineRangeAt(bufferRange.endLine + 1), hunks)
    return !(
      beyond.kind === 'anchored' &&
      beyond.range.startLine <= diskLines.length &&
      (beyond.range.startLine < diskLines.length || diskLines[beyond.range.startLine - 1] !== '')
    )
  }
  const afterLines = expectedAfter.split('\n')
  if (!verifyContextLinesAgainstDisk(diskLines, bufferRange.endLine + 1, afterLines, hunks)) {
    return false
  }
  if (afterLines.length < INLINE_CHAT_CONTEXT_LINE_COUNT) {
    const beyond = reverseMapLineRangeThroughHunks(
      lineRangeAt(bufferRange.endLine + 1 + afterLines.length),
      hunks
    )
    if (beyond.kind === 'anchored' && beyond.range.startLine <= diskLines.length) {
      return false
    }
  }
  return true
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
  const fallbackUncommitted = () =>
    buildUncommittedClassification(input, anchorFilePath, 'working-tree', headSha, fallbackFp)

  const hasLossyDirty =
    dirtyBuffer.selectedLines.some(hasLossyReplacementChar) ||
    hasLossyReplacementChar(dirtyBuffer.contextBefore) ||
    hasLossyReplacementChar(dirtyBuffer.contextAfter)
  if (hasLossyDirty || headSha === null) {
    return fallbackUncommitted()
  }
  const diskMapping = reverseMapLineRangeThroughHunks(input.range, dirtyBuffer.hunks)
  if (diskMapping.kind !== 'anchored') {
    return fallbackUncommitted()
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
    return fallbackUncommitted()
  }
  const diskLines = splitNormalizedLines(diskResult.text)
  const diskFp = computeSelectedLinesFingerprint(
    diskLines,
    diskMapping.range.startLine,
    diskMapping.range.endLine
  )
  if (
    !diskFp ||
    !normalizedLinesMatch(diskFp.selectedLines, fallbackFp.selectedLines) ||
    !matchesDiskWindowContext(
      diskLines,
      input.range,
      diskMapping.range,
      dirtyBuffer.hunks,
      fallbackFp.contextBefore,
      fallbackFp.contextAfter
    )
  ) {
    return fallbackUncommitted()
  }
  const headMapping = reverseMapLineRangeBetweenTexts(
    headBlob.text,
    diskResult.text,
    diskMapping.range
  )
  if (headMapping.kind !== 'anchored') {
    return fallbackUncommitted()
  }
  const headLines = splitNormalizedLines(headBlob.text)
  const headFp = computeSelectedLinesFingerprint(
    headLines,
    headMapping.range.startLine,
    headMapping.range.endLine
  )
  if (!headFp || !normalizedLinesMatch(headFp.selectedLines, fallbackFp.selectedLines)) {
    return fallbackUncommitted()
  }
  const commitMeta = await readCommitMetadata(repoIdentity.repoRoot, headSha, gitOptions)
  if (!commitMeta) {
    return fallbackUncommitted()
  }
  return buildCommitClassification(input, anchorFilePath, headMapping.range, headFp, commitMeta)
}
