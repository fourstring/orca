import * as path from 'node:path'
import type { GitDiffResult } from '../../../../shared/git/diff/git-diff-compare-types'
import type { GitDiffReadProof } from '../../../../shared/git/status/git-status-types'
import { normalizeInlineChatRelativePath } from '../../../../shared/inline-chat/inline-chat-path-validation'
import { gitExecFileAsync } from '../../command-runner/git-exec-file'
import { gitReadOptionsForWorktree } from '../../command-runner/git-runtime-options'
import { joinWslUncGitPath } from '../../../../shared/file-access/wsl-paths'
import { resolveWorktreeHostPath } from '../../../../shared/git/metadata/git-metadata-path'
import { stableInFlightKey } from '../../../../shared/concurrency/in-flight-promise-dedupe'
import { gitReportedPath } from '../git-pathspec'
import { gitDiffReadOptionsKey } from '../git-runtime-options-cache-key'
import { gitDiffReadDedupe, settledDiffCache } from '../git-read-cache-invalidation'
import { buildBlobDiffResult } from './diff-result'
import { readFileDiffStamp, type FileDiffStampOptions } from './file-diff-stamp'
import {
  blobConversion,
  type GitBlobReadResult,
  type GitDiffReadOptions,
  readGitBlobAtIndexPath,
  readGitBlobAtOidPath,
  readWorkingTreeFile
} from './git-blob-read'
import {
  findContainingSubmodule,
  listSubmodulePaths,
  resolveSubmoduleWorktreePath
} from '../submodules/submodule-paths'
import {
  readGitlinkOidFromIndex,
  readGitlinkOidFromTree,
  readWorkingSubmoduleHead
} from '../submodules/submodule-gitlink-oid'
import {
  buildSubmoduleInnerCommitRangeDiff,
  buildSubmodulePointerDiff
} from '../submodules/submodule-diff'

type FileDiffOptions = FileDiffStampOptions

export function validateDiffOldPath(value: string): string {
  return normalizeInlineChatRelativePath(value.replaceAll('\\', '/'))
}

async function resolveHeadSha(worktreePath: string, options: GitDiffReadOptions) {
  const result = await gitExecFileAsync(
    ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'],
    gitReadOptionsForWorktree(worktreePath, options)
  ).catch(() => null)
  const sha = result?.stdout.trim()
  return sha && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) ? sha : undefined
}

export async function getDiff(
  worktreePath: string,
  filePath: string,
  staged: boolean,
  compareAgainstHead = false,
  options: FileDiffOptions = {}
): Promise<GitDiffResult & GitDiffReadProof> {
  if (options.oldPath !== undefined) {
    validateDiffOldPath(options.oldPath)
  }
  const readKey = stableInFlightKey([
    'diff',
    worktreePath,
    filePath,
    staged,
    compareAgainstHead,
    staged || compareAgainstHead ? (options.oldPath ?? null) : null,
    ...gitDiffReadOptionsKey(filePath, options)
  ])
  // Register before any await so concurrent reads also coalesce settled-cache lookup I/O.
  return gitDiffReadDedupe.run(readKey, () =>
    loadDiffThroughSettledCache(
      readKey,
      worktreePath,
      filePath,
      staged,
      compareAgainstHead,
      options
    )
  )
}

/** Reuse only proven inputs; stamp before reading so later state changes invalidate the cached result. */
async function loadDiffThroughSettledCache(
  readKey: string,
  worktreePath: string,
  filePath: string,
  staged: boolean,
  compareAgainstHead: boolean,
  options: FileDiffOptions
): Promise<GitDiffResult & GitDiffReadProof> {
  // Start the mutation fence before awaited stats so writes during stamp collection also invalidate the read.
  const readGeneration = settledDiffCache.beginRead()
  const hasCachedDiff = settledDiffCache.peek(readKey) !== undefined
  const stamp = await readFileDiffStamp(
    worktreePath,
    filePath,
    staged,
    compareAgainstHead,
    options,
    hasCachedDiff
  )
  const cached = settledDiffCache.get(readKey, stamp)
  if (cached) {
    return cached
  }
  const loaded = await loadDiff(worktreePath, filePath, staged, compareAgainstHead, options)
  if (loaded.reusable) {
    settledDiffCache.set(readKey, stamp, loaded.result, readGeneration)
  }
  return loaded.result
}

/** Submodule routes and failed blob reads cannot prove this repo's stamped state reusable. */
type LoadedDiff = { result: GitDiffResult & GitDiffReadProof; reusable: boolean }

async function loadDiff(
  worktreePath: string,
  filePath: string,
  staged: boolean,
  compareAgainstHead: boolean,
  options: FileDiffOptions
): Promise<LoadedDiff> {
  // Gitlinks are not blobs: route root paths to pointer diffs and inner paths to submodule reads.
  const submodulePaths = await listSubmodulePaths(worktreePath, options)
  if (submodulePaths.length > 0) {
    const normalizedFilePath = gitReportedPath(filePath, worktreePath, options).replace(/\/+$/, '')
    const matchedSubmodule = findContainingSubmodule(submodulePaths, normalizedFilePath)
    if (matchedSubmodule) {
      // Validate .gitmodules paths so crafted entries cannot escape the worktree.
      const submoduleWorktreePath = resolveSubmoduleWorktreePath(worktreePath, matchedSubmodule)
      if (normalizedFilePath === matchedSubmodule) {
        return notReusable(
          await buildSubmodulePointerDiff(
            worktreePath,
            matchedSubmodule,
            staged,
            compareAgainstHead,
            options,
            submoduleWorktreePath
          )
        )
      }
      const innerPath = normalizedFilePath.slice(matchedSubmodule.length + 1)
      const fromOid = staged
        ? await readGitlinkOidFromTree(worktreePath, 'HEAD', matchedSubmodule, options)
        : (await readGitlinkOidFromIndex(worktreePath, matchedSubmodule, options)) ||
          (await readGitlinkOidFromTree(worktreePath, 'HEAD', matchedSubmodule, options))
      const toOid = staged
        ? await readGitlinkOidFromIndex(worktreePath, matchedSubmodule, options)
        : await readWorkingSubmoduleHead(submoduleWorktreePath, options)
      // A moved gitlink represents committed changes even when the submodule worktree is clean.
      if (fromOid && toOid && fromOid !== toOid) {
        const range = await buildSubmoduleInnerCommitRangeDiff(
          submoduleWorktreePath,
          innerPath,
          fromOid,
          toOid,
          options,
          // The unstaged route is editable, so it shows checkout bytes.
          staged ? 'textconv' : 'checkout'
        )
        return notReusable({
          ...range,
          headSha: staged ? fromOid : toOid,
          submoduleRoot: matchedSubmodule
        })
      }
      // The inner read stamps and caches against the submodule's own repo state.
      const inner = await getDiff(submoduleWorktreePath, innerPath, staged, compareAgainstHead, {
        ...options,
        oldPath: options.oldPath?.startsWith(`${matchedSubmodule}/`)
          ? options.oldPath.slice(matchedSubmodule.length + 1)
          : undefined
      })
      const submoduleRoot = inner.submoduleRoot
        ? `${matchedSubmodule}/${inner.submoduleRoot}`
        : matchedSubmodule
      return notReusable({ ...inner, submoduleRoot })
    }
  }

  let blobs: [GitBlobReadResult, GitBlobReadResult]
  const proof: GitDiffReadProof = {}
  const conversion = blobConversion(
    worktreePath,
    filePath,
    options,
    // The working-tree side is editable, so show the Git side as checkout would write it.
    staged ? 'textconv' : 'checkout'
  )
  const leftConversion =
    (staged || compareAgainstHead) && options.oldPath !== undefined
      ? blobConversion(worktreePath, options.oldPath, options, staged ? 'textconv' : 'checkout')
      : conversion

  try {
    const readHead = async (): Promise<GitBlobReadResult> => {
      const sha = await resolveHeadSha(worktreePath, options)
      if (!sha) {
        return { content: '', isBinary: false, exists: false, failed: true }
      }
      const blob = await readGitBlobAtOidPath(
        worktreePath,
        sha,
        options.oldPath ?? filePath,
        options,
        leftConversion
      )
      if (!blob.failed) {
        proof.headSha = sha
        if (blob.transformed) {
          proof.originalTransformed = true
        }
      }
      return blob
    }
    if (staged) {
      // HEAD and index blobs are independent; read them concurrently.
      blobs = await Promise.all([
        readHead(),
        readGitBlobAtIndexPath(worktreePath, filePath, options, conversion)
      ])
      if (blobs[1].indexOid !== undefined) {
        proof.indexOid = blobs[1].indexOid
      }
    } else {
      // A path missing from the index (untracked, even if HEAD has it) has an empty left side.
      // WSL Git can use a Linux cwd while Node needs its Win32 spelling.
      const hostWorktreePath = resolveWorktreeHostPath(worktreePath, options)
      const [leftBlob, rightBlob, currentHead] = await Promise.all([
        compareAgainstHead
          ? readHead()
          : readGitBlobAtIndexPath(worktreePath, filePath, options, conversion),
        hostWorktreePath
          ? readWorkingTreeFile(
              joinWslUncGitPath(
                hostWorktreePath,
                gitReportedPath(filePath, worktreePath, options)
              ) ?? path.join(hostWorktreePath, filePath),
              options
            )
          : Promise.resolve(UNSPELLABLE_WORKING_TREE_READ),
        compareAgainstHead ? undefined : resolveHeadSha(worktreePath, options)
      ])
      if (currentHead) {
        proof.headSha = currentHead
      }
      if (leftBlob.indexOid !== undefined) {
        proof.indexOid = leftBlob.indexOid
      }
      blobs = [leftBlob, rightBlob]
    }
  } catch {
    return notReusable(buildBlobDiffResult(undefined, undefined, filePath, options.maxContentBytes))
  }

  const [leftBlob, rightBlob] = blobs
  const result = buildBlobDiffResult(
    leftBlob,
    rightBlob,
    filePath,
    options.maxContentBytes,
    !rightBlob.exists && !rightBlob.failed
  )
  // Converted output and the LFS store can change independently of the stamp.
  const reusable =
    canReuseBlob(leftBlob) &&
    canReuseBlob(rightBlob) &&
    !(await conversion.hasDriver) &&
    !(await leftConversion.hasDriver)
  if (result.kind === 'text' && !result.largeDiffRenderLimit && rightBlob.utf8DiskSignature) {
    result.modifiedUtf8DiskSignature = await rightBlob.utf8DiskSignature()
  }
  return { result: { ...result, ...proof }, reusable }
}

/** A worktree path with no host spelling is a read failure, never a proven deletion. */
const UNSPELLABLE_WORKING_TREE_READ: GitBlobReadResult = {
  content: '',
  isBinary: false,
  exists: true,
  failed: true
}

function canReuseBlob(blob: GitBlobReadResult): boolean {
  return !blob.failed && !blob.lfsPointer
}

function notReusable(result: GitDiffResult & GitDiffReadProof): LoadedDiff {
  return { result, reusable: false }
}
