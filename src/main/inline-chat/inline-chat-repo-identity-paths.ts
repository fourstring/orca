import { posix, win32 } from 'node:path'
import {
  isWindowsAbsolutePathLike,
  normalizeRuntimePathSeparators
} from '../../shared/file-access/cross-platform-path'
import { resolveRealPathSync } from '../../shared/file-access/real-path-sync'
import {
  foldWslUncPathCaseInsensitiveParts,
  isWslUncPath,
  toLinuxPath,
  toWslExecutionSpace
} from '../../shared/file-access/wsl-paths'
import { translateWslOutputPath } from '../git/command-runner/host-routing/wsl-path-translation'
import {
  looksLikePosixAbsolutePath,
  resolveRevParsePath
} from '../git/worktrees/catalog/worktree-path-comparison'

export const INLINE_CHAT_GIT_KEY_PREFIX = 'git:'
export const INLINE_CHAT_FOLDER_KEY_PREFIX = 'folder:'

const WINDOWS_DRIVE_PREFIX_RE = /^([A-Za-z]):[\\/](.*)$/
const DRVFS_LINUX_PATH_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/

export type ParsedGitRevParsePaths = {
  toplevel: string
  commonDir: string
}

export type InlineChatPathNormalizeOptions = {
  platform?: NodeJS.Platform
  resolveRealPath?: boolean
}

export function stripTrailingSlash(pathValue: string): string {
  if (!pathValue.endsWith('/') || pathValue === '/' || /^[A-Za-z]:\/$/.test(pathValue)) {
    return pathValue
  }
  return pathValue.replace(/\/+$/, '')
}

export function isAbsoluteAnyFlavor(pathValue: string): boolean {
  return isWindowsAbsolutePathLike(pathValue) || looksLikePosixAbsolutePath(pathValue)
}

export function isWindowsFlavor(pathValue: string): boolean {
  return isWindowsAbsolutePathLike(pathValue) || pathValue.includes('\\')
}

function normalizeRevParseOutputPath(rawPath: string): string {
  if (isWindowsAbsolutePathLike(rawPath)) {
    return stripTrailingSlash(normalizeRuntimePathSeparators(win32.normalize(rawPath)))
  }
  return stripTrailingSlash(posix.normalize(rawPath))
}

function inferWslDriveExecutionCwd(cwd: string, rawToplevel: string): string {
  const driveMatch = WINDOWS_DRIVE_PREFIX_RE.exec(cwd)
  if (!driveMatch) {
    return toWslExecutionSpace(cwd)
  }
  const driveLetter = driveMatch[1].toLowerCase()
  const rest = driveMatch[2].replace(/\\/g, '/')
  const mountMatch = new RegExp(`^(\\/(?:[^/]+\\/)*)${driveLetter}(?:\\/|$)`, 'i').exec(rawToplevel)
  if (mountMatch) {
    const prefix = `${mountMatch[1]}${driveLetter}`
    return rest ? `${prefix}/${rest}` : prefix
  }
  return toLinuxPath(cwd)
}

/**
 * Parse `git rev-parse --show-toplevel --git-common-dir` output (compatible with Git 2.25-2.30
 * where `--git-common-dir` may be relative to the invocation cwd).
 */
export function parseGitRevParsePaths(stdout: string, cwd: string): ParsedGitRevParsePaths | null {
  const lines = stdout
    .split('\n')
    .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
    .filter((line) => line.length > 0)
  if (lines.length !== 2) {
    return null
  }
  const [rawToplevel, rawCommonDir] = lines
  if (!isAbsoluteAnyFlavor(rawToplevel) || !rawCommonDir || rawCommonDir.startsWith('--')) {
    return null
  }
  const executionCwd =
    looksLikePosixAbsolutePath(rawToplevel) && isWindowsAbsolutePathLike(cwd) && !isWslUncPath(cwd)
      ? inferWslDriveExecutionCwd(cwd, rawToplevel)
      : toWslExecutionSpace(cwd)
  const resolvedCommonDir = resolveRevParsePath(executionCwd, rawCommonDir)
  return {
    toplevel: normalizeRevParseOutputPath(rawToplevel),
    commonDir: normalizeRevParseOutputPath(resolvedCommonDir)
  }
}

/** Canonicalize a path for cross-worktree identity keys using realpath + platform case folding. */
export function normalizeInlineChatIdentityPath(
  rawPath: string,
  options: InlineChatPathNormalizeOptions = {}
): string {
  const platform = options.platform ?? process.platform
  const shouldResolveReal = options.resolveRealPath !== false && !isWslUncPath(rawPath)
  const candidate = shouldResolveReal ? (resolveRealPathSync(rawPath) ?? rawPath) : rawPath

  const wslFolded = foldWslUncPathCaseInsensitiveParts(candidate)
  if (wslFolded) {
    return stripTrailingSlash(wslFolded)
  }
  if (isWindowsAbsolutePathLike(candidate)) {
    const normalized = stripTrailingSlash(
      normalizeRuntimePathSeparators(win32.normalize(candidate))
    )
    return normalized.toLowerCase()
  }
  const normalizedPosix = stripTrailingSlash(posix.normalize(candidate))
  if (DRVFS_LINUX_PATH_RE.test(normalizedPosix)) {
    return normalizedPosix.toLowerCase()
  }
  if (platform === 'darwin') {
    return normalizedPosix.normalize('NFC').toLowerCase()
  }
  return normalizedPosix
}

export function buildInlineChatGitRepoKey(
  commonDir: string,
  options: InlineChatPathNormalizeOptions & { wslDistro?: string } = {}
): string {
  const normalized = normalizeInlineChatIdentityPath(commonDir, {
    platform: options.platform,
    resolveRealPath: options.wslDistro ? false : options.resolveRealPath
  })
  return options.wslDistro
    ? `wsl:${options.wslDistro}::${normalized}`
    : `${INLINE_CHAT_GIT_KEY_PREFIX}${normalized}`
}

export function buildInlineChatFolderRepoKey(
  workspaceRoot: string,
  options: InlineChatPathNormalizeOptions = {}
): string {
  return `${INLINE_CHAT_FOLDER_KEY_PREFIX}${normalizeInlineChatIdentityPath(workspaceRoot, options)}`
}

export function translateGitToplevelToHostPath(
  toplevel: string,
  probeDir: string,
  wslDistro?: string
): string {
  return wslDistro || isWslUncPath(probeDir)
    ? translateWslOutputPath(toplevel, probeDir, wslDistro ? { wslDistro } : {})
    : toplevel
}
