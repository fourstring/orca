import { posix, win32 } from 'node:path'
import {
  isWindowsAbsolutePathLike,
  normalizeRuntimePathSeparators
} from '../../shared/file-access/cross-platform-path'
import { resolveRealPathSync } from '../../shared/file-access/real-path-sync'
import {
  foldWslUncPathCaseInsensitiveParts,
  isWslUncPath,
  parseWslUncPath,
  toLinuxPath,
  toWindowsWslUncPath,
  toWslExecutionSpace
} from '../../shared/file-access/wsl-paths'
import { translateWslOutputPath } from '../git/command-runner/host-routing/wsl-path-translation'
import {
  looksLikePosixAbsolutePath,
  resolveRevParsePath
} from '../git/worktrees/catalog/worktree-path-comparison'
import {
  DEFAULT_WSL_AUTOMOUNT_ROOT,
  wslAutomountRootFor,
  wslDrivePathUnderRoots
} from '../wsl/filesystem/wsl-automount-root'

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
  wslDistro?: string
  caseInsensitivePosix?: boolean
}

export function stripTrailingSlash(pathValue: string): string {
  if (!pathValue.endsWith('/') || pathValue === '/' || /^[A-Za-z]:\/$/.test(pathValue)) {
    return pathValue
  }
  return pathValue.replace(/\/+$/, '')
}

function stripTrailingBackslash(pathValue: string): string {
  if (!pathValue.endsWith('\\') || /^[A-Za-z]:\\$/.test(pathValue)) {
    return pathValue
  }
  const unc = parseWslUncPath(pathValue)
  if (unc && unc.linuxPath === '/') {
    return pathValue
  }
  return pathValue.replace(/\\+$/, '')
}

export function isAbsoluteAnyFlavor(pathValue: string): boolean {
  return isWindowsAbsolutePathLike(pathValue) || looksLikePosixAbsolutePath(pathValue)
}

export function isWindowsFlavor(pathValue: string): boolean {
  return isWindowsAbsolutePathLike(pathValue) || pathValue.includes('\\')
}

/** True only when calling host fs.realpathSync on `rawPath` is safe for the target platform and namespace. */
export function canUseHostRealPath(rawPath: string, platform: NodeJS.Platform): boolean {
  if (platform !== process.platform || isWslUncPath(rawPath)) {
    return false
  }
  return process.platform === 'win32'
    ? isWindowsAbsolutePathLike(rawPath)
    : looksLikePosixAbsolutePath(rawPath)
}

function normalizeRevParseOutputPath(rawPath: string): string {
  if (isWindowsAbsolutePathLike(rawPath)) {
    return stripTrailingSlash(normalizeRuntimePathSeparators(win32.normalize(rawPath)))
  }
  return stripTrailingSlash(posix.normalize(rawPath))
}

function matchLinuxMountRootForDrive(
  linuxPath: string,
  driveLetter: string,
  windowsRest: string,
  wslDistro?: string
): { mountPrefix: string; tail: string } | null {
  const normalizedLinux = stripTrailingSlash(posix.normalize(linuxPath))
  const lowerRest = windowsRest.replace(/\/+$/, '').toLowerCase()
  const lowerDrive = driveLetter.toLowerCase()

  if (wslDistro) {
    const knownRoot = wslAutomountRootFor(wslDistro)
    const rootWithSlash = knownRoot.endsWith('/') ? knownRoot : `${knownRoot}/`
    const knownPrefix = `${rootWithSlash}${lowerDrive}`
    if (
      normalizedLinux.toLowerCase() === knownPrefix ||
      normalizedLinux.toLowerCase().startsWith(`${knownPrefix}/`)
    ) {
      return {
        mountPrefix: normalizedLinux.slice(0, knownPrefix.length),
        tail: normalizedLinux.slice(knownPrefix.length).replace(/^\/+/, '')
      }
    }
  }

  // Scan segments left-to-right and verify suffix containment so inner segments matching the drive letter never double-match.
  const segments = normalizedLinux.split('/').filter(Boolean)
  let firstMatch: { mountPrefix: string; tail: string } | null = null
  for (let index = 0; index < segments.length; index += 1) {
    if (segments[index].toLowerCase() !== lowerDrive) {
      continue
    }
    const mountPrefix = `/${segments.slice(0, index + 1).join('/')}`
    const tail = segments.slice(index + 1).join('/')
    const lowerTail = tail.toLowerCase()
    const match = { mountPrefix, tail }
    if (!firstMatch) {
      firstMatch = match
    }
    if (lowerTail === '' || lowerRest === lowerTail || lowerRest.startsWith(`${lowerTail}/`)) {
      return match
    }
  }
  return firstMatch
}

function inferWslDriveExecutionCwd(cwd: string, rawToplevel: string, wslDistro?: string): string {
  const driveMatch = WINDOWS_DRIVE_PREFIX_RE.exec(cwd)
  if (!driveMatch) {
    return toWslExecutionSpace(cwd)
  }
  const driveLetter = driveMatch[1].toLowerCase()
  const rest = driveMatch[2].replace(/\\/g, '/').replace(/\/+$/, '')
  const matched = matchLinuxMountRootForDrive(rawToplevel, driveLetter, rest, wslDistro)
  if (matched) {
    return rest ? `${matched.mountPrefix}/${rest}` : matched.mountPrefix
  }
  return toLinuxPath(cwd)
}

/**
 * Parse `git rev-parse --show-toplevel --git-common-dir [--show-prefix]` output
 * (compatible with Git 2.25-2.30 where `--git-common-dir` may be relative to the invocation cwd).
 */
export function parseGitRevParsePaths(
  stdout: string,
  cwd: string,
  options: { wslDistro?: string } = {}
): ParsedGitRevParsePaths | null {
  const trimmedTrailing = stdout.endsWith('\r\n')
    ? stdout.slice(0, -2)
    : stdout.endsWith('\n')
      ? stdout.slice(0, -1)
      : stdout
  const lines = trimmedTrailing
    .split('\n')
    .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
  if (lines.length !== 2 && lines.length !== 3) {
    return null
  }
  const [rawToplevel, rawCommonDir, rawPrefix] = lines
  if (!isAbsoluteAnyFlavor(rawToplevel) || !rawCommonDir || rawCommonDir.startsWith('--')) {
    return null
  }
  if (rawPrefix !== undefined && rawPrefix.startsWith('--')) {
    return null
  }

  let executionCwd: string
  if (rawPrefix !== undefined) {
    // `--show-prefix` gives the exact cwd relative to `--show-toplevel`, avoiding symlink/automount guessing.
    executionCwd = rawPrefix ? resolveRevParsePath(rawToplevel, rawPrefix) : rawToplevel
  } else if (
    looksLikePosixAbsolutePath(rawToplevel) &&
    isWindowsAbsolutePathLike(cwd) &&
    !isWslUncPath(cwd)
  ) {
    executionCwd = inferWslDriveExecutionCwd(cwd, rawToplevel, options.wslDistro)
  } else {
    const resolvedCwd = canUseHostRealPath(cwd, process.platform)
      ? (resolveRealPathSync(cwd) ?? cwd)
      : cwd
    executionCwd = toWslExecutionSpace(resolvedCwd)
  }

  const resolvedCommonDir = resolveRevParsePath(executionCwd, rawCommonDir)
  return {
    toplevel: normalizeRevParseOutputPath(rawToplevel),
    commonDir: normalizeRevParseOutputPath(resolvedCommonDir)
  }
}

function isDrvfsMountedLinuxPath(normalizedPosix: string, wslDistro?: string): boolean {
  if (DRVFS_LINUX_PATH_RE.test(normalizedPosix)) {
    return true
  }
  const roots = wslDistro
    ? [DEFAULT_WSL_AUTOMOUNT_ROOT, wslAutomountRootFor(wslDistro)]
    : [DEFAULT_WSL_AUTOMOUNT_ROOT]
  return wslDrivePathUnderRoots(normalizedPosix, roots) !== null
}

/** Canonicalize a path for cross-worktree identity keys using realpath + platform case folding. */
export function normalizeInlineChatIdentityPath(
  rawPath: string,
  options: InlineChatPathNormalizeOptions = {}
): string {
  const platform = options.platform ?? process.platform
  const shouldResolveReal =
    options.resolveRealPath !== false && canUseHostRealPath(rawPath, platform)
  const candidate = shouldResolveReal ? (resolveRealPathSync(rawPath) ?? rawPath) : rawPath

  const rawWslFolded = foldWslUncPathCaseInsensitiveParts(candidate)
  if (rawWslFolded) {
    const normalizedWsl = foldWslUncPathCaseInsensitiveParts(win32.normalize(candidate))
    return stripTrailingSlash(normalizedWsl ?? rawWslFolded)
  }
  if (isWindowsAbsolutePathLike(candidate)) {
    const normalized = stripTrailingSlash(
      normalizeRuntimePathSeparators(win32.normalize(candidate))
    )
    return normalized.toLowerCase()
  }
  const normalizedPosix = stripTrailingSlash(posix.normalize(candidate))
  if (options.caseInsensitivePosix || isDrvfsMountedLinuxPath(normalizedPosix, options.wslDistro)) {
    return normalizedPosix.toLowerCase()
  }
  if (platform === 'darwin') {
    return normalizedPosix.normalize('NFC').toLowerCase()
  }
  return normalizedPosix
}

/** Preserve real host-executable casing and native WSL UNC prefix for fs/git cwd use. */
export function resolveHostExecutablePath(
  rawPath: string,
  platform: NodeJS.Platform = process.platform
): string {
  if (isWslUncPath(rawPath)) {
    return stripTrailingBackslash(win32.normalize(rawPath))
  }
  if (canUseHostRealPath(rawPath, platform)) {
    const real = resolveRealPathSync(rawPath)
    if (real) {
      return isWindowsAbsolutePathLike(real)
        ? stripTrailingBackslash(real)
        : stripTrailingSlash(real)
    }
  }
  if (isWindowsAbsolutePathLike(rawPath)) {
    return stripTrailingBackslash(win32.normalize(rawPath))
  }
  return stripTrailingSlash(posix.normalize(rawPath))
}

export function buildInlineChatGitRepoKey(
  commonDir: string,
  options: InlineChatPathNormalizeOptions = {}
): string {
  const normalizedDistro = options.wslDistro?.trim().toLowerCase()
  const normalized = normalizeInlineChatIdentityPath(commonDir, {
    platform: options.platform,
    resolveRealPath: normalizedDistro ? false : options.resolveRealPath,
    wslDistro: options.wslDistro,
    caseInsensitivePosix: options.caseInsensitivePosix
  })
  return normalizedDistro
    ? `wsl:${normalizedDistro}::${normalized}`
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
  const unc = parseWslUncPath(probeDir)
  if (unc && toplevel.startsWith('/')) {
    return toWindowsWslUncPath(toplevel, unc.distro)
  }
  if (!wslDistro || !toplevel.startsWith('/')) {
    return toplevel
  }
  const translated = translateWslOutputPath(toplevel, probeDir, { wslDistro })
  if (WINDOWS_DRIVE_PREFIX_RE.test(translated)) {
    return translated
  }
  const driveMatch = WINDOWS_DRIVE_PREFIX_RE.exec(probeDir)
  if (driveMatch) {
    const driveLetter = driveMatch[1].toUpperCase()
    const rest = driveMatch[2].replace(/\\/g, '/')
    const matched = matchLinuxMountRootForDrive(toplevel, driveLetter, rest, wslDistro)
    if (matched) {
      const tail = matched.tail.replace(/\//g, '\\')
      return tail ? `${driveLetter}:\\${tail}` : `${driveLetter}:\\`
    }
  }
  return translated
}
