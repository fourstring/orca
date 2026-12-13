import { lstat, stat } from 'node:fs/promises'
import { posix, win32 } from 'node:path'
import { relativePathInsideRoot } from '../../shared/file-access/cross-platform-path'
import { isWslUncPath } from '../../shared/file-access/wsl-paths'
import { normalizeInlineChatRelativePath } from '../../shared/inline-chat/inline-chat-path-validation'
import {
  containsControlChar,
  joinWithPathFlavor,
  relativeInsideCaseInsensitivePosixRoot,
  relativeInsideWslUncRoot,
  splitParentAndBase
} from './inline-chat-probe-path-matching'
import {
  canUseHostRealPath,
  isAbsoluteAnyFlavor,
  isWindowsFlavor,
  resolveRealPathAsync,
  type InlineChatPathNormalizeOptions
} from './inline-chat-repo-identity-paths'

export type ResolvedProbeTarget = {
  probeDir: string
  absFilePath: string | null
  tailFromProbe: string | null
}

async function isExistingDirectory(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory()
  } catch {
    return false
  }
}

export async function hasLocalDotGitMarker(dirPath: string): Promise<boolean> {
  if (isWslUncPath(dirPath)) {
    return false
  }
  try {
    const markerPath = (isWindowsFlavor(dirPath) ? win32 : posix).join(dirPath, '.git')
    await lstat(markerPath)
    return true
  } catch {
    return false
  }
}

export async function isLocalSymlinkBoundary(dirPath: string): Promise<boolean> {
  if (isWslUncPath(dirPath)) {
    return false
  }
  try {
    return (await lstat(dirPath)).isSymbolicLink()
  } catch {
    return false
  }
}

async function resolveExistingParentWithTail(
  targetPath: string,
  platform: NodeJS.Platform
): Promise<string | null> {
  if (!canUseHostRealPath(targetPath, platform)) {
    return null
  }
  const initialSplit = splitParentAndBase(targetPath)
  if (!initialSplit) {
    return resolveRealPathAsync(targetPath)
  }
  let current = initialSplit.parent
  const tailSegments = [initialSplit.base]
  while (true) {
    const real = await resolveRealPathAsync(current)
    if (real) {
      return joinWithPathFlavor(real, tailSegments.toReversed().join('/'))
    }
    const split = splitParentAndBase(current)
    if (!split) {
      return null
    }
    tailSegments.push(split.base)
    current = split.parent
  }
}

async function relativeInsideWorkspace(
  workspaceRoot: string,
  targetPath: string,
  platform: NodeJS.Platform
): Promise<string | null> {
  const direct = relativePathInsideRoot(workspaceRoot, targetPath)
  if (direct !== null) {
    return direct
  }
  if (canUseHostRealPath(workspaceRoot, platform)) {
    const [realRoot, realTarget] = await Promise.all([
      resolveRealPathAsync(workspaceRoot),
      resolveExistingParentWithTail(targetPath, platform)
    ])
    if (realRoot && realTarget) {
      const fromReal = relativePathInsideRoot(realRoot, realTarget)
      if (fromReal !== null) {
        return fromReal
      }
    }
  }
  if (isWslUncPath(workspaceRoot) && isWslUncPath(targetPath)) {
    return relativeInsideWslUncRoot(workspaceRoot, targetPath)
  }
  return platform === 'darwin'
    ? relativeInsideCaseInsensitivePosixRoot(workspaceRoot, targetPath)
    : null
}

/**
 * Synchronously compute the lexical parent directory for in-flight coalescing without FS I/O.
 * Returns null when an absolute path needs async realpath checks to verify workspace containment.
 */
export function computeLexicalProbeDir(
  workspaceRoot: string,
  targetFilePath?: string | null
): string | null {
  if (!targetFilePath) {
    return workspaceRoot
  }
  if (containsControlChar(targetFilePath)) {
    throw new Error('Target file path must not contain control characters')
  }
  let relativeFromWorkspace: string
  if (isAbsoluteAnyFlavor(targetFilePath)) {
    const direct = relativePathInsideRoot(workspaceRoot, targetFilePath)
    if (direct === null) {
      return null
    }
    if (direct === '') {
      return workspaceRoot
    }
    relativeFromWorkspace = normalizeInlineChatRelativePath(direct)
  } else {
    relativeFromWorkspace = normalizeInlineChatRelativePath(targetFilePath)
  }
  const dirSegments = relativeFromWorkspace.split('/').slice(0, -1)
  return dirSegments.length > 0
    ? joinWithPathFlavor(workspaceRoot, dirSegments.join('/'))
    : workspaceRoot
}

/** Resolve the probe directory inside workspaceRoot, walking up when a target file or its directory is deleted. */
export async function resolveProbeTarget(
  workspaceRoot: string,
  targetFilePath?: string | null,
  platform: NodeJS.Platform = process.platform
): Promise<ResolvedProbeTarget> {
  if (!targetFilePath) {
    return { probeDir: workspaceRoot, absFilePath: null, tailFromProbe: null }
  }
  if (containsControlChar(targetFilePath)) {
    throw new Error('Target file path must not contain control characters')
  }

  let relativeFromWorkspace: string
  if (isAbsoluteAnyFlavor(targetFilePath)) {
    const rel = await relativeInsideWorkspace(workspaceRoot, targetFilePath, platform)
    if (rel === null) {
      throw new Error('Target file path must be inside workspaceRoot')
    }
    if (rel === '') {
      return { probeDir: workspaceRoot, absFilePath: null, tailFromProbe: null }
    }
    relativeFromWorkspace = normalizeInlineChatRelativePath(rel)
  } else {
    relativeFromWorkspace = normalizeInlineChatRelativePath(targetFilePath)
  }

  const segments = relativeFromWorkspace.split('/')
  const absFilePath = joinWithPathFlavor(workspaceRoot, relativeFromWorkspace)
  const dirSegments = segments.slice(0, -1)
  const tailSegments = [segments.at(-1)!]

  if (canUseHostRealPath(workspaceRoot, platform) && (await isExistingDirectory(workspaceRoot))) {
    while (dirSegments.length > 0) {
      const candidateDir = joinWithPathFlavor(workspaceRoot, dirSegments.join('/'))
      if (await isExistingDirectory(candidateDir)) {
        return {
          probeDir: candidateDir,
          absFilePath,
          tailFromProbe: tailSegments.toReversed().join('/')
        }
      }
      tailSegments.push(dirSegments.pop()!)
    }
    return {
      probeDir: workspaceRoot,
      absFilePath,
      tailFromProbe: tailSegments.toReversed().join('/')
    }
  }

  const probeDir =
    dirSegments.length > 0
      ? joinWithPathFlavor(workspaceRoot, dirSegments.join('/'))
      : workspaceRoot
  return { probeDir, absFilePath, tailFromProbe: tailSegments[0] }
}

/** Walk up one directory toward workspaceRoot without escaping it (used for deleted subdirs over WSL UNC). */
export function stepProbeTargetUp(
  workspaceRoot: string,
  target: ResolvedProbeTarget
): ResolvedProbeTarget | null {
  if (!target.absFilePath || !target.tailFromProbe) {
    return null
  }
  if (relativePathInsideRoot(workspaceRoot, target.probeDir) === '') {
    return null
  }
  const split = splitParentAndBase(target.probeDir)
  if (!split || relativePathInsideRoot(workspaceRoot, split.parent) === null) {
    return null
  }
  return {
    probeDir: split.parent,
    absFilePath: target.absFilePath,
    tailFromProbe: `${split.base}/${target.tailFromProbe}`
  }
}

/** Compute the validated POSIX anchorFilePath relative to `rootPath` without dereferencing file symlinks. */
export async function computeAnchorFilePath(
  target: ResolvedProbeTarget,
  rootPath: string,
  options: InlineChatPathNormalizeOptions = {}
): Promise<string | null> {
  if (!target.absFilePath || !target.tailFromProbe) {
    return null
  }
  const platform = options.platform ?? process.platform
  const canRealProbe =
    options.resolveRealPath !== false && canUseHostRealPath(target.probeDir, platform)
  const canRealRoot = options.resolveRealPath !== false && canUseHostRealPath(rootPath, platform)
  const [resolvedProbe, resolvedRoot] = await Promise.all([
    canRealProbe ? resolveRealPathAsync(target.probeDir) : Promise.resolve(null),
    canRealRoot ? resolveRealPathAsync(rootPath) : Promise.resolve(null)
  ])
  const canonicalProbeDir = resolvedProbe ?? target.probeDir
  const canonicalRoot = resolvedRoot ?? rootPath
  const canonicalFilePath = joinWithPathFlavor(canonicalProbeDir, target.tailFromProbe)

  const relative =
    relativePathInsideRoot(canonicalRoot, canonicalFilePath) ??
    (isWslUncPath(canonicalRoot) && isWslUncPath(canonicalFilePath)
      ? relativeInsideWslUncRoot(canonicalRoot, canonicalFilePath)
      : platform === 'darwin'
        ? relativeInsideCaseInsensitivePosixRoot(canonicalRoot, canonicalFilePath)
        : null)
  if (!relative) {
    return null
  }
  return normalizeInlineChatRelativePath(relative)
}

/** List directories from `startDir` up to and including `stopDir` (strictly inside `stopDir`). */
export function listAncestorDirsUpTo(startDir: string, stopDir: string): string[] {
  const dirs: string[] = []
  let current = startDir
  for (let depth = 0; depth < 256; depth += 1) {
    dirs.push(current)
    if (relativePathInsideRoot(stopDir, current) === '') {
      break
    }
    const split = splitParentAndBase(current)
    if (!split || relativePathInsideRoot(stopDir, split.parent) === null) {
      break
    }
    current = split.parent
  }
  return dirs
}
