import {
  reverseMapLineRangeBetweenTexts,
  splitNormalizedLines
} from '../../shared/inline-chat/git-hunk-line-mapper'
import {
  doesInlineChatSelectionMatchLines,
  isValidGitCommitSha,
  normalizeInlineChatRelativePath
} from '../../shared/inline-chat/inline-chat-path-validation'
import type { InlineChatUncommittedSource } from '../../shared/inline-chat/inline-chat-types'
import {
  buildAnchorSharedFields,
  buildCommitClassification,
  buildUncommittedClassification,
  classifyWorkingTreeWithHunks,
  type ClassifiedInlineChatAnchor,
  type ClassifyInlineChatAnchorInput
} from './inline-chat-anchor-creation-dirty'
import {
  computeFingerprintFromSelectedLines,
  computeSelectedLinesFingerprint,
  hasLossyReplacementChar,
  hasNulChar,
  normalizedLinesMatch,
  splitAndFingerprintText,
  validateInlineChatLineRange,
  verifiedInlineChatContent,
  type InlineChatSelectedLinesFingerprint,
  type InlineChatTextReadResult
} from './inline-chat-anchor-fingerprint'
import {
  buildGitBlobSpec,
  buildGitIndexBlobSpec,
  readCommitMetadata,
  readDiskFileText,
  readGitBlobText,
  resolveGitHeadSha,
  resolveRepoRelativeAnchorPath,
  type InlineChatGitCommandOptions
} from './inline-chat-anchor-git-commands'
import { throwIfInlineChatAborted } from './inline-chat-git-error-classification'
import type { InlineChatGitRepoIdentity } from './inline-chat-repo-identity'
import { readStageZeroOid } from '../git/source-control/diffs/git-blob-read'
import { buildInlineChatGitBufferOptions } from './inline-chat-anchor-git-exec'

export type { ClassifiedInlineChatAnchor, ClassifyInlineChatAnchorInput }

function extractReadableText(
  result: InlineChatTextReadResult,
  description: string,
  expected?: string
): { text: string; lossless: boolean } {
  if (result.kind === 'missing') {
    throw new Error(`${description} not found`)
  }
  if (result.kind === 'lossy-or-binary' && result.invalidUtf8) {
    throw new Error(`${description} is binary or not valid UTF-8`)
  }
  const text = result.kind === 'text' ? result.text : result.fallbackText
  return { text: verifiedInlineChatContent(text, expected), lossless: result.kind === 'text' }
}

function fingerprintMutableSelection(text: string, input: ClassifyInlineChatAnchorInput) {
  const { lines, fingerprint } = splitAndFingerprintText(text, input.range)
  if (!doesInlineChatSelectionMatchLines(lines, input.range, input.selectedRawText)) {
    throw new Error('The selection has changed. Select the text again and reopen Inline chat.')
  }
  return fingerprint
}

async function classifyFolderAnchor(
  input: ClassifyInlineChatAnchorInput,
  anchorFilePath: string,
  signal?: AbortSignal
): Promise<ClassifiedInlineChatAnchor> {
  throwIfInlineChatAborted(signal)
  let fingerprint: InlineChatSelectedLinesFingerprint
  if (input.dirtyBuffer?.kind === 'full') {
    fingerprint = splitAndFingerprintText(input.dirtyBuffer.content, input.range).fingerprint
  } else if (input.dirtyBuffer?.kind === 'hunks') {
    fingerprint = computeFingerprintFromSelectedLines(
      input.dirtyBuffer.selectedLines,
      input.dirtyBuffer.contextBefore,
      input.dirtyBuffer.contextAfter
    )
  } else {
    const disk = await readDiskFileText(input.repoIdentity.repoRoot, anchorFilePath, {
      ...(input.repoIdentity.kind === 'git' && input.repoIdentity.wslDistro
        ? { wslDistro: input.repoIdentity.wslDistro }
        : {}),
      ...(input.platform ? { platform: input.platform } : {})
    })
    throwIfInlineChatAborted(signal)
    const { text } = extractReadableText(disk, anchorFilePath, input.expectedContentSha256)
    fingerprint = fingerprintMutableSelection(text, input)
  }
  return {
    ...buildAnchorSharedFields(input, anchorFilePath, input.range, fingerprint),
    remoteKeys: [],
    anchorKind: 'folder',
    uncommittedState: 'active',
    uncommittedSource: null,
    originCommitSha: null,
    originCommitSubject: null,
    originCommitTimestamp: null,
    baseCommitSha: null,
    ownerWorktreeKey: null
  }
}

async function classifyCommitViewAnchor(
  input: ClassifyInlineChatAnchorInput,
  repoIdentity: InlineChatGitRepoIdentity,
  anchorFilePath: string,
  commitSha: string,
  gitOptions: InlineChatGitCommandOptions
): Promise<ClassifiedInlineChatAnchor> {
  if (!isValidGitCommitSha(commitSha)) {
    throw new Error(`Invalid commit SHA: ${commitSha}`)
  }
  const [commitMeta, blobResult] = await Promise.all([
    readCommitMetadata(repoIdentity.repoRoot, commitSha, gitOptions),
    readGitBlobText(repoIdentity.repoRoot, buildGitBlobSpec(commitSha, anchorFilePath), gitOptions)
  ])
  throwIfInlineChatAborted(gitOptions.signal)
  if (!commitMeta) {
    throw new Error(`Commit not found: ${commitSha}`)
  }
  const { text } = extractReadableText(blobResult, anchorFilePath, input.expectedContentSha256)
  const { fingerprint } = splitAndFingerprintText(text, input.range)
  return buildCommitClassification(input, anchorFilePath, input.range, fingerprint, commitMeta)
}

async function classifyLiveSourceAnchor(
  input: ClassifyInlineChatAnchorInput,
  repoIdentity: InlineChatGitRepoIdentity,
  anchorFilePath: string,
  source: InlineChatUncommittedSource,
  providedHeadSha: string | null,
  gitOptions: InlineChatGitCommandOptions
): Promise<ClassifiedInlineChatAnchor> {
  if (providedHeadSha !== null && !isValidGitCommitSha(providedHeadSha)) {
    throw new Error(`Invalid HEAD commit SHA: ${providedHeadSha}`)
  }
  const { expectedIndexOid } = input
  if (expectedIndexOid !== undefined) {
    const oid = await readStageZeroOid(
      anchorFilePath,
      buildInlineChatGitBufferOptions(repoIdentity.repoRoot, gitOptions),
      gitOptions.gitExecBuffer
    )
    if (!oid || oid !== expectedIndexOid) {
      throw new Error('The index has changed. Select the text again and reopen Inline chat.')
    }
  }
  const headSha = providedHeadSha ?? (await resolveGitHeadSha(repoIdentity.repoRoot, gitOptions))
  throwIfInlineChatAborted(gitOptions.signal)
  if (source === 'working-tree' && input.dirtyBuffer?.kind === 'hunks') {
    return classifyWorkingTreeWithHunks(
      input,
      repoIdentity,
      anchorFilePath,
      headSha,
      input.dirtyBuffer,
      gitOptions
    )
  }

  const headPromise: Promise<InlineChatTextReadResult> =
    headSha === null
      ? Promise.resolve({ kind: 'missing' })
      : readGitBlobText(
          repoIdentity.repoRoot,
          buildGitBlobSpec(headSha, anchorFilePath),
          gitOptions
        )
  const currentPromise: Promise<InlineChatTextReadResult> =
    source === 'index'
      ? readGitBlobText(
          repoIdentity.repoRoot,
          expectedIndexOid ?? buildGitIndexBlobSpec(anchorFilePath),
          gitOptions
        )
      : input.dirtyBuffer?.kind === 'full'
        ? Promise.resolve(
            hasLossyReplacementChar(input.dirtyBuffer.content)
              ? {
                  kind: 'lossy-or-binary',
                  fallbackText: input.dirtyBuffer.content,
                  invalidUtf8: false
                }
              : { kind: 'text', text: input.dirtyBuffer.content }
          )
        : readDiskFileText(repoIdentity.repoRoot, anchorFilePath, {
            ...(repoIdentity.wslDistro ? { wslDistro: repoIdentity.wslDistro } : {}),
            ...(input.platform ? { platform: input.platform } : {})
          })

  const [headBlob, currentSource] = await Promise.all([headPromise, currentPromise])
  throwIfInlineChatAborted(gitOptions.signal)
  const currentReadable = extractReadableText(
    currentSource,
    source === 'index' ? `Index blob :0:${anchorFilePath}` : `Working-tree file ${anchorFilePath}`,
    input.expectedContentSha256
  )
  const currentFp =
    source === 'working-tree' && input.dirtyBuffer
      ? splitAndFingerprintText(currentReadable.text, input.range).fingerprint
      : fingerprintMutableSelection(currentReadable.text, input)

  if (headSha === null || headBlob.kind !== 'text' || !currentReadable.lossless) {
    return buildUncommittedClassification(input, anchorFilePath, source, headSha, currentFp)
  }
  const headMapping = reverseMapLineRangeBetweenTexts(
    headBlob.text,
    currentReadable.text,
    input.range
  )
  if (headMapping.kind !== 'anchored') {
    return buildUncommittedClassification(input, anchorFilePath, source, headSha, currentFp)
  }
  const headLines = splitNormalizedLines(headBlob.text)
  const headFp = computeSelectedLinesFingerprint(
    headLines,
    headMapping.range.startLine,
    headMapping.range.endLine
  )
  if (!headFp || !normalizedLinesMatch(headFp.selectedLines, currentFp.selectedLines)) {
    return buildUncommittedClassification(input, anchorFilePath, source, headSha, currentFp)
  }
  const commitMeta = await readCommitMetadata(repoIdentity.repoRoot, headSha, gitOptions)
  throwIfInlineChatAborted(gitOptions.signal)
  if (!commitMeta) {
    return buildUncommittedClassification(input, anchorFilePath, source, headSha, currentFp)
  }
  return buildCommitClassification(input, anchorFilePath, headMapping.range, headFp, commitMeta)
}

/** Classify a new selection per Spec §4.3 into a `commit`, `uncommitted`, or `folder` anchor payload. */
export async function classifyInlineChatAnchorForCreate(
  input: ClassifyInlineChatAnchorInput,
  options: InlineChatGitCommandOptions = {}
): Promise<ClassifiedInlineChatAnchor> {
  throwIfInlineChatAborted(options.signal)
  const anchorFilePath = input.workspaceRoot
    ? await resolveRepoRelativeAnchorPath(
        input.workspaceRoot,
        input.filePath,
        input.repoIdentity.repoRoot,
        input.platform ?? process.platform
      )
    : normalizeInlineChatRelativePath(input.filePath)
  throwIfInlineChatAborted(options.signal)
  validateInlineChatLineRange(input.range)
  if (input.dirtyBuffer?.kind === 'full' && hasNulChar(input.dirtyBuffer.content)) {
    throw new Error(`Dirty buffer for ${anchorFilePath} is binary (contains NUL bytes)`)
  }
  if (input.dirtyBuffer?.kind === 'hunks') {
    if (
      input.dirtyBuffer.selectedLines.length !==
      input.range.endLine - input.range.startLine + 1
    ) {
      throw new Error('dirtyBuffer.selectedLines length must match inclusive selection line count')
    }
    if (
      input.dirtyBuffer.selectedLines.some(hasNulChar) ||
      hasNulChar(input.dirtyBuffer.contextBefore) ||
      hasNulChar(input.dirtyBuffer.contextAfter)
    ) {
      throw new Error(`Dirty buffer for ${anchorFilePath} is binary (contains NUL bytes)`)
    }
  }

  if (
    input.expectedIndexOid !== undefined &&
    (input.repoIdentity.kind !== 'git' || input.viewTarget.kind !== 'index')
  ) {
    throw new Error('An index proof requires a Git index target.')
  }
  if (input.repoIdentity.kind === 'folder' || input.viewTarget.kind === 'folder') {
    return classifyFolderAnchor(input, anchorFilePath, options.signal)
  }

  const gitOptions: InlineChatGitCommandOptions = {
    ...options,
    repoCommonDirKey: input.repoIdentity.repoCommonDirKey,
    gitCommonDir: input.repoIdentity.gitCommonDir,
    ...(input.repoIdentity.wslDistro ? { wslDistro: input.repoIdentity.wslDistro } : {})
  }

  switch (input.viewTarget.kind) {
    case 'commit':
      return classifyCommitViewAnchor(
        input,
        input.repoIdentity,
        anchorFilePath,
        input.viewTarget.commitSha,
        gitOptions
      )
    case 'index':
    case 'working-tree':
      return classifyLiveSourceAnchor(
        input,
        input.repoIdentity,
        anchorFilePath,
        input.viewTarget.kind,
        input.viewTarget.headSha,
        gitOptions
      )
  }
}
