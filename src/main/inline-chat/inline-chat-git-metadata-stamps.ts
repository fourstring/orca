import { stat } from 'node:fs/promises'
import { posix, win32 } from 'node:path'
import { isWindowsAbsolutePathLike } from '../../shared/file-access/cross-platform-path'
import { isWslUncPath } from '../../shared/file-access/wsl-paths'
import { DEFAULT_TRUNK_CANDIDATE_REFS } from './inline-chat-trunk-ref'

export type GitMetadataFileStamp = {
  path: string
  mtimeMs: number | null
  size: number | null
}

async function readFileStamp(
  filePath: string
): Promise<{ mtimeMs: number | null; size: number | null }> {
  try {
    const stats = await stat(filePath)
    return { mtimeMs: stats.mtimeMs, size: stats.size }
  } catch {
    return { mtimeMs: null, size: null }
  }
}

function joinCommonDirPath(hostCommonDir: string, relativePosixPath: string): string {
  const segments = relativePosixPath.split('/').filter(Boolean)
  return isWindowsAbsolutePathLike(hostCommonDir)
    ? win32.join(hostCommonDir, ...segments)
    : posix.join(hostCommonDir, ...segments)
}

/** Snapshot `.git/config`, `packed-refs`, and trunk ref candidate stamps for zero-subprocess freshness checks. */
export async function snapshotGitMetadataStamps(
  hostCommonDir: string,
  configuredBaseRefs: readonly string[],
  resolvedTrunkRef: string | null
): Promise<GitMetadataFileStamp[]> {
  if (isWslUncPath(hostCommonDir)) {
    return []
  }
  try {
    if (!(await stat(hostCommonDir)).isDirectory()) {
      return []
    }
  } catch {
    return []
  }
  const relativePaths = new Set<string>([
    'config',
    'packed-refs',
    ...DEFAULT_TRUNK_CANDIDATE_REFS,
    ...configuredBaseRefs
  ])
  if (resolvedTrunkRef) {
    relativePaths.add(resolvedTrunkRef)
  }
  return Promise.all(
    [...relativePaths].map(async (relPath) => {
      const fullPath = joinCommonDirPath(hostCommonDir, relPath)
      const stamp = await readFileStamp(fullPath)
      return { path: fullPath, mtimeMs: stamp.mtimeMs, size: stamp.size }
    })
  )
}

export async function areGitMetadataStampsFresh(
  watchedStamps: readonly GitMetadataFileStamp[]
): Promise<boolean> {
  const checks = await Promise.all(
    watchedStamps.map(async (expected) => {
      const current = await readFileStamp(expected.path)
      return current.mtimeMs === expected.mtimeMs && current.size === expected.size
    })
  )
  return checks.every(Boolean)
}
