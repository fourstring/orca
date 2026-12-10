import { lstatSync, statSync } from 'node:fs'
import { posix, win32 } from 'node:path'
import { relativePathInsideRoot } from '../../shared/file-access/cross-platform-path'
import { resolveRealPathSync } from '../../shared/file-access/real-path-sync'
import { isWslUncPath } from '../../shared/file-access/wsl-paths'
import { normalizeInlineChatRelativePath } from '../../shared/inline-chat/inline-chat-path-validation'
import { looksLikePosixAbsolutePath } from '../git/worktrees/catalog/worktree-path-comparison'
import {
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
  if (isWindowsFlavor(pathValue)) {
    const normalized = win32.normalize(pathValue)
    const parent = win32.dirname(normalized)
    if (parent === normalized) {
      return null
    }
    return { parent, base: win32.basename(normalized) }
  }
  const normalized = posix.normalize(pathValue)
  const parent = posix.dirname(normalized)
  if (parent === normalized) {
    return null
  }
  return { parent, base: posix.basename(normalized) }
}

function joinWithPathFlavor(baseDir: string, posixRelative: string): string {
  const segments = posixRelative.split('/').filter(Boolean)
  if (segments.length === 0) {
    return baseDir
  }
  return isWindowsFlavor(baseDir)
    ? win32.join(baseDir, ...segments)
    : posix.join(baseDir, ...segments)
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
    const markerPath = isWindowsFlavor(dirPath)
      ? win32.join(dirPath, '.git')
      : posix.join(dirPath, '.git')
    return lstatSync(markerPath, { throwIfNoEntry: false }) !== undefined
  } catch {
    return false
  }
}

function relativeInsideCaseInsensitivePosixRoot(
  rootPath: string,
  candidatePath: string
): string | null {
  if (!looksLikePosixAbsolutePath(rootPath) || !looksLikePosixAbsolutePath(candidatePath)) {
    return null
  }
  const normalizedRoot = stripTrailingSlash(posix.normalize(rootPath)).normalize('NFC')
  const normalizedCandidate = stripTrailingSlash(posix.normalize(candidatePath)).normalize('NFC')
  const rootLower = normalizedRoot.toLowerCase()
  const candidateLower = normalizedCandidate.toLowerCase()
  if (candidateLower === rootLower) {
    return ''
  }
  const prefix = rootLower === '/' ? '/' : `${rootLower}/`
  if (!candidateLower.startsWith(prefix)) {
    return null
  }
  return normalizedCandidate.slice(prefix.length)
}

function resolveExistingParentWithTail(targetPath: string): string | null {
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
  if (!isWslUncPath(workspaceRoot) && !isWslUncPath(targetPath)) {
    const realRoot = resolveRealPathSync(workspaceRoot)
    const realTarget = resolveExistingParentWithTail(targetPath)
    if (realRoot && realTarget) {
      const fromReal = relativePathInsideRoot(realRoot, realTarget)
      if (fromReal !== null) {
        return fromReal
      }
    }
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

  if (!isWslUncPath(workspaceRoot) && isExistingDirectory(workspaceRoot)) {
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
  const canRealPath =
    options.resolveRealPath !== false && !isWslUncPath(target.probeDir) && !isWslUncPath(rootPath)
  const canonicalProbeDir = canRealPath
    ? (resolveRealPathSync(target.probeDir) ?? target.probeDir)
    : target.probeDir
  const canonicalRoot = canRealPath ? (resolveRealPathSync(rootPath) ?? rootPath) : rootPath
  const canonicalFilePath = joinWithPathFlavor(canonicalProbeDir, target.tailFromProbe)

  const relative =
    relativePathInsideRoot(canonicalRoot, canonicalFilePath) ??
    (platform === 'darwin'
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
