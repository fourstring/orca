import {
  GIT_UNIFIED_ZERO_DIFF_ARGS,
  parseUnifiedZeroDiffHunks,
  type ParsedUnifiedZeroDiff
} from '../../shared/inline-chat/git-hunk-line-mapper'
import { isValidGitCommitSha } from '../../shared/inline-chat/inline-chat-path-validation'
import { gitExecFileAsync, gitExecFileAsyncBuffer } from '../git/command-runner/git-exec-file'
import { isMaxBufferOverflowError } from '../git/command-runner/process-capture/max-buffer-overflow'
import { MAX_GIT_SHOW_BYTES } from '../git/source-control/git-show-max-bytes'
import type { InlineChatCommitMetadata } from './inline-chat-anchor-cache'
import {
  decodeLosslessUtf8Buffer,
  type InlineChatTextReadResult
} from './inline-chat-anchor-fingerprint'
import {
  buildInlineChatGitBufferOptions,
  buildInlineChatGitExecOptions,
  isFatalGitTransportError,
  readGitExitCode,
  resolveGitCacheScope,
  type InlineChatGitCommandOptions
} from './inline-chat-anchor-git-exec'

export {
  buildGitBlobSpec,
  buildGitIndexBlobSpec,
  buildInlineChatGitExecOptions,
  readDiskFileText,
  resolveGitCurrentBranchRef,
  resolveGitHeadSha,
  resolveHostDiskFilePath,
  resolveRepoRelativeAnchorPath,
  type InlineChatGitBufferExec,
  type InlineChatGitCommandOptions,
  type ReadDiskFileTextOptions
} from './inline-chat-anchor-git-exec'
export {
  invalidateInlineChatAnchorResolverCaches,
  registerInlineChatAnchorCacheInvalidationListener,
  type InlineChatAnchorCacheInvalidationListener,
  type InlineChatCommitMetadata
} from './inline-chat-anchor-cache'

export type GitBatchObjectType = 'blob' | 'commit' | 'tree' | 'tag'

export type GitBatchCheckEntry =
  | { exists: true; oid: string; type: GitBatchObjectType }
  | { exists: false; oid: null; type: null }

export type DiffGitBlobsOptions = InlineChatGitCommandOptions & {
  leftBlobOid?: string
  rightBlobOid?: string
}

const BATCH_CHECK_LINE_RE = /^([0-9a-f]{40,64}) (blob|commit|tree|tag)$/

function parseBatchObjectType(raw: string): GitBatchObjectType | null {
  switch (raw) {
    case 'blob':
    case 'commit':
    case 'tree':
    case 'tag':
      return raw
    default:
      return null
  }
}

function hasBatchControlChar(spec: string): boolean {
  return spec.includes('\n') || spec.includes('\r') || spec.includes('\0')
}

/** Verify any number of commit/blob specs in a single `git cat-file --batch-check` invocation. */
export async function batchCheckGitObjects(
  repoRoot: string,
  specs: readonly string[],
  options: InlineChatGitCommandOptions = {}
): Promise<Map<string, GitBatchCheckEntry>> {
  const results = new Map<string, GitBatchCheckEntry>()
  const uniqueValid: string[] = []
  const seen = new Set<string>()
  for (const spec of specs) {
    if (seen.has(spec)) {
      continue
    }
    seen.add(spec)
    if (spec.length === 0 || hasBatchControlChar(spec)) {
      results.set(spec, { exists: false, oid: null, type: null })
      continue
    }
    uniqueValid.push(spec)
  }
  if (uniqueValid.length === 0) {
    return results
  }

  const exec = options.gitExec ?? gitExecFileAsync
  // Omitting %(rest) preserves spaces inside `<sha>:<path>` specs across Git >= 2.25.
  const { stdout } = await exec(
    ['cat-file', '--batch-check=%(objectname) %(objecttype)'],
    buildInlineChatGitExecOptions(repoRoot, options, { stdin: `${uniqueValid.join('\n')}\n` })
  )
  const trimmed = stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout
  const lines = trimmed.length === 0 ? [] : trimmed.split('\n')
  if (lines.length !== uniqueValid.length) {
    throw new Error(
      `git cat-file --batch-check returned ${lines.length} lines for ${uniqueValid.length} specs`
    )
  }
  for (let index = 0; index < uniqueValid.length; index += 1) {
    const rawLine = lines[index].endsWith('\r') ? lines[index].slice(0, -1) : lines[index]
    const match = BATCH_CHECK_LINE_RE.exec(rawLine)
    const parsedType = match ? parseBatchObjectType(match[2]) : null
    if (match && parsedType) {
      results.set(uniqueValid[index], { exists: true, oid: match[1], type: parsedType })
    } else {
      results.set(uniqueValid[index], { exists: false, oid: null, type: null })
    }
  }
  return results
}

export async function isGitCommitAncestor(
  repoRoot: string,
  ancestorSha: string,
  descendantSha: string,
  options: InlineChatGitCommandOptions = {}
): Promise<boolean> {
  if (!isValidGitCommitSha(ancestorSha) || !isValidGitCommitSha(descendantSha)) {
    return false
  }
  if (ancestorSha === descendantSha) {
    return true
  }
  const cache = resolveGitCacheScope(repoRoot, options)
  const cacheKey = cache ? `${cache.scopeKey}\0${ancestorSha}\0${descendantSha}` : ''
  if (cache) {
    const cached = cache.store.ancestors.get(cacheKey)
    if (cached.hit) {
      return cached.value
    }
  }
  const exec = options.gitExec ?? gitExecFileAsync
  try {
    await exec(
      ['merge-base', '--is-ancestor', ancestorSha, descendantSha],
      buildInlineChatGitExecOptions(repoRoot, options)
    )
    cache?.store.ancestors.set(cacheKey, cache.scopeKey, true, true)
    return true
  } catch (error) {
    if (isFatalGitTransportError(error, options.signal)) {
      throw error
    }
    const exitCode = readGitExitCode(error)
    if (exitCode === 1) {
      cache?.store.ancestors.set(cacheKey, cache.scopeKey, false, false)
      return false
    }
    if (exitCode === 128) {
      return false
    }
    throw error
  }
}

export async function readGitBlobText(
  repoRoot: string,
  revSpec: string,
  options: InlineChatGitCommandOptions = {}
): Promise<InlineChatTextReadResult> {
  const execBuffer = options.gitExecBuffer ?? gitExecFileAsyncBuffer
  try {
    const { stdout } = await execBuffer(
      ['cat-file', 'blob', '--', revSpec],
      buildInlineChatGitBufferOptions(repoRoot, options)
    )
    return decodeLosslessUtf8Buffer(stdout)
  } catch (error) {
    if (isFatalGitTransportError(error, options.signal)) {
      throw error
    }
    if (isMaxBufferOverflowError(error)) {
      return { kind: 'lossy-or-binary', fallbackText: '', invalidUtf8: true }
    }
    const exitCode = readGitExitCode(error)
    if (exitCode === 128) {
      return { kind: 'missing' }
    }
    throw error
  }
}

export async function diffGitBlobsUnifiedZero(
  repoRoot: string,
  refSpec: string,
  targetSpec: string,
  options: DiffGitBlobsOptions = {}
): Promise<ParsedUnifiedZeroDiff> {
  if (options.leftBlobOid && options.rightBlobOid && options.leftBlobOid === options.rightBlobOid) {
    return { kind: 'text', hunks: [] }
  }
  if (refSpec === targetSpec) {
    return { kind: 'text', hunks: [] }
  }
  const cache = resolveGitCacheScope(repoRoot, options)
  const pairKey =
    options.leftBlobOid && options.rightBlobOid
      ? `${options.leftBlobOid}\0${options.rightBlobOid}`
      : `${refSpec}\0${targetSpec}`
  const cacheKey = cache ? `${cache.scopeKey}\0${pairKey}` : ''
  if (cache) {
    const cached = cache.store.blobDiffs.get(cacheKey)
    if (cached.hit) {
      return cached.value
    }
  }
  const exec = options.gitExec ?? gitExecFileAsync
  // Passing pure blob OIDs avoids `..` range parsing errors on filenames like `foo..bar`.
  const useBlobOids =
    options.leftBlobOid !== undefined &&
    options.rightBlobOid !== undefined &&
    isValidGitCommitSha(options.leftBlobOid) &&
    isValidGitCommitSha(options.rightBlobOid)
  const leftArg = useBlobOids && options.leftBlobOid ? options.leftBlobOid : refSpec
  const rightArg = useBlobOids && options.rightBlobOid ? options.rightBlobOid : targetSpec
  try {
    const { stdout } = await exec(
      ['-c', 'diff.interHunkContext=0', ...GIT_UNIFIED_ZERO_DIFF_ARGS, leftArg, rightArg],
      buildInlineChatGitExecOptions(repoRoot, options, { maxBuffer: MAX_GIT_SHOW_BYTES })
    )
    const parsed = parseUnifiedZeroDiffHunks(stdout)
    cache?.store.blobDiffs.set(cacheKey, cache.scopeKey, parsed, useBlobOids)
    return parsed
  } catch (error) {
    if (isFatalGitTransportError(error, options.signal)) {
      throw error
    }
    if (isMaxBufferOverflowError(error)) {
      return { kind: 'binary-diff' }
    }
    throw error
  }
}

export async function readCommitMetadata(
  repoRoot: string,
  sha: string,
  options: InlineChatGitCommandOptions = {}
): Promise<InlineChatCommitMetadata | null> {
  if (!isValidGitCommitSha(sha)) {
    return null
  }
  const cache = resolveGitCacheScope(repoRoot, options)
  const cacheKey = cache ? `${cache.scopeKey}\0${sha}` : ''
  if (cache) {
    const cached = cache.store.commitMetadata.get(cacheKey)
    if (cached.hit) {
      return cached.value
    }
  }
  const exec = options.gitExec ?? gitExecFileAsync
  try {
    const { stdout } = await exec(
      ['show', '-s', '--no-show-signature', '--format=%ct%n%s', `${sha}^{commit}`],
      buildInlineChatGitExecOptions(repoRoot, options)
    )
    const trimmed = stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout
    const newlineIndex = trimmed.indexOf('\n')
    const rawTimestamp = (newlineIndex === -1 ? trimmed : trimmed.slice(0, newlineIndex)).replace(
      /\r$/,
      ''
    )
    const subject = (newlineIndex === -1 ? '' : trimmed.slice(newlineIndex + 1)).replace(/\r$/, '')
    const timestamp = Number.parseInt(rawTimestamp, 10)
    if (!Number.isFinite(timestamp)) {
      return null
    }
    const meta: InlineChatCommitMetadata = { sha, subject, timestamp }
    cache?.store.commitMetadata.set(cacheKey, cache.scopeKey, meta, true)
    return meta
  } catch (error) {
    if (isFatalGitTransportError(error, options.signal)) {
      throw error
    }
    const exitCode = readGitExitCode(error)
    if (exitCode === 128) {
      cache?.store.commitMetadata.set(cacheKey, cache.scopeKey, null, false)
      return null
    }
    throw error
  }
}
