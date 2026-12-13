import { posix, win32 } from 'node:path'
import { foldWslUncPathCaseInsensitiveParts } from '../../shared/file-access/wsl-paths'
import { looksLikePosixAbsolutePath } from '../git/worktrees/catalog/worktree-path-comparison'
import { isWindowsFlavor, stripTrailingSlash } from './inline-chat-repo-identity-paths'

export function containsControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) {
      return true
    }
  }
  return false
}

export function splitParentAndBase(pathValue: string): { parent: string; base: string } | null {
  const pathApi = isWindowsFlavor(pathValue) ? win32 : posix
  const normalized = pathApi.normalize(pathValue)
  const parent = pathApi.dirname(normalized)
  return parent === normalized ? null : { parent, base: pathApi.basename(normalized) }
}

export function joinWithPathFlavor(baseDir: string, posixRelative: string): string {
  const segments = posixRelative.split('/').filter(Boolean)
  if (segments.length === 0) {
    return baseDir
  }
  return (isWindowsFlavor(baseDir) ? win32 : posix).join(baseDir, ...segments)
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
export function relativeInsideCaseInsensitivePosixRoot(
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
export function relativeInsideWslUncRoot(rootPath: string, candidatePath: string): string | null {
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
