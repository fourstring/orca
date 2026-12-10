import { lstatSync, statSync } from 'node:fs'
import { posix, win32 } from 'node:path'
import { relativePathInsideRoot } from '../../shared/file-access/cross-platform-path'
import { resolveRealPathSync } from '../../shared/file-access/real-path-sync'
import {
  foldWslUncPathCaseInsensitiveParts,
  isWslUncPath
} from '../../shared/file-access/wsl-paths'
import { normalizeInlineChatRelativePath } from '../../shared/inline-chat/inline-chat-path-validation'
import { looksLikePosixAbsolutePath } from '../git/worktrees/catalog/worktree-path-comparison'
import {
  canUseHostRealPath,
  isAbsoluteAnyFlavor,
  isWindowsFlavor,
  stripTrailingSlash,
  type InlineChatPathNormalizeOptions
} from './inline-chat-repo-identity-paths'

export type ResolvedProbeTarget = {
  probeDir: string
  absFilePath: string | null
  tailFromProbe: string | null
}

function containsControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) {
      return true
    }
  }
  return false
}

function splitParentAndBase(pathValue: string): { parent: string; base: string } | null {
  const pathApi = isWindowsFlavor(pathValue) ? win32 : posix
  const normalized = pathApi.normalize(pathValue)
  const parent = pathApi.dirname(normalized)
  return parent === normalized ? null : { parent, base: pathApi.basename(normalized) }
}

function joinWithPathFlavor(baseDir: string, posixRelative: string): string {
  const segments = posixRelative.split('/').filter(Boolean)
  if (segments.length === 0) {
    return baseDir
  }
  return (isWindowsFlavor(baseDir) ? win32 : posix).join(baseDir, ...segments)
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath, { throwIfNoEntry: false })?.isDirectory() === true
  } catch {
    return false
  }
}

export function hasLocalDotGitMarker(dirPath: string): boolean {
  if (isWslUncPath(dirPath)) {
    return false
  }
  try {
    const markerPath = (isWindowsFlavor(dirPath) ? win32 : posix).join(dirPath, '.git')
    return lstatSync(markerPath, { throwIfNoEntry: false }) !== undefined
  } catch {
    return false
  }
}

export function isLocalSymlinkBoundary(dirPath: string): boolean {
  if (isWslUncPath(dirPath)) {
    return false
  }
  try {
    return lstatSync(dirPath, { throwIfNoEntry: false })?.isSymbolicLink() === true
  } catch {
    return false
  }
}

function sliceTailPastSegments(
  rootSegments: readonly string[],
  candidateCompareSegments: readonly string[],
  candidateOriginalSegments: readonly string[]
): string | null {
  if (candidateCompareSegments.length < rootSegments.length) {
    return null
  }
  for (let index = 0; index < rootSegments.length; index += 1) {
    if (candidateCompareSegments[index] !== rootSegments[index]) {
      return null
    }
  }
  return candidateOriginalSegments.slice(rootSegments.length).join('/')
}

/** Compare by path segments so Unicode case-folding length changes (e.g. U+0130 -> i+U+0307) never corrupt tails. */
function relativeInsideCaseInsensitivePosixRoot(
  rootPath: string,
  candidatePath: string
): string | null {
  if (!looksLikePosixAbsolutePath(rootPath) || !looksLikePosixAbsolutePath(candidatePath)) {
    return null
  }
  const rootSegments = stripTrailingSlash(posix.normalize(rootPath))
    .normalize('NFC')
    .split('/')
    .filter(Boolean)
    .map((segment) => segment.toLowerCase())
  const originalSegments = stripTrailingSlash(posix.normalize(candidatePath))
    .normalize('NFC')
    .split('/')
    .filter(Boolean)
  const compareSegments = originalSegments.map((segment) => segment.toLowerCase())
  return sliceTailPastSegments(rootSegments, compareSegments, originalSegments)
}

/** Compare WSL UNC paths folding share/distro/drvfs segments while preserving original tail casing. */
function relativeInsideWslUncRoot(rootPath: string, candidatePath: string): string | null {
  const foldedRoot = foldWslUncPathCaseInsensitiveParts(win32.normalize(rootPath))
  const foldedCandidate = foldWslUncPathCaseInsensitiveParts(win32.normalize(candidatePath))
  if (!foldedRoot || !foldedCandidate) {
    return null
  }
  const rootSegments = foldedRoot.split('/').filter(Boolean)
  const compareSegments = foldedCandidate.split('/').filter(Boolean)
  const originalSegments = win32
    .normalize(candidatePath)
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
  return sliceTailPastSegments(rootSegments, compareSegments, originalSegments)
}

function resolveExistingParentWithTail(
  targetPath: string,
  platform: NodeJS.Platform
): string | null {
  if (!canUseHostRealPath(targetPath, platform)) {
    return null
  }
  const initialSplit = splitParentAndBase(targetPath)
  if (!initialSplit) {
    return resolveRealPathSync(targetPath)
  }
  let current = initialSplit.parent
  const tailSegments = [initialSplit.base]
  while (true) {
    const real = resolveRealPathSync(current)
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

function relativeInsideWorkspace(
  workspaceRoot: string,
  targetPath: string,
  platform: NodeJS.Platform
): string | null {
  const direct = relativePathInsideRoot(workspaceRoot, targetPath)
  if (direct !== null) {
    return direct
  }
  if (canUseHostRealPath(workspaceRoot, platform)) {
    const realRoot = resolveRealPathSync(workspaceRoot)
    const realTarget = resolveExistingParentWithTail(targetPath, platform)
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

/** Resolve the probe directory inside workspaceRoot, walking up when a target file or its directory is deleted. */
export function resolveProbeTarget(
  workspaceRoot: string,
  targetFilePath?: string | null,
  platform: NodeJS.Platform = process.platform
): ResolvedProbeTarget {
  if (!targetFilePath) {
    return { probeDir: workspaceRoot, absFilePath: null, tailFromProbe: null }
  }
  if (containsControlChar(targetFilePath)) {
    throw new Error('Target file path must not contain control characters')
  }

  let relativeFromWorkspace: string
  if (isAbsoluteAnyFlavor(targetFilePath)) {
    const rel = relativeInsideWorkspace(workspaceRoot, targetFilePath, platform)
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

  if (canUseHostRealPath(workspaceRoot, platform) && isExistingDirectory(workspaceRoot)) {
    while (dirSegments.length > 0) {
      const candidateDir = joinWithPathFlavor(workspaceRoot, dirSegments.join('/'))
      if (isExistingDirectory(candidateDir)) {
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
export function computeAnchorFilePath(
  target: ResolvedProbeTarget,
  rootPath: string,
  options: InlineChatPathNormalizeOptions = {}
): string | null {
  if (!target.absFilePath || !target.tailFromProbe) {
    return null
  }
  const platform = options.platform ?? process.platform
  const canRealProbe =
    options.resolveRealPath !== false && canUseHostRealPath(target.probeDir, platform)
  const canRealRoot = options.resolveRealPath !== false && canUseHostRealPath(rootPath, platform)
  const canonicalProbeDir = canRealProbe
    ? (resolveRealPathSync(target.probeDir) ?? target.probeDir)
    : target.probeDir
  const canonicalRoot = canRealRoot ? (resolveRealPathSync(rootPath) ?? rootPath) : rootPath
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
