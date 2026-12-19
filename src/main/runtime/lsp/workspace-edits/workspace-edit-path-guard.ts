import { lstat, readlink, realpath } from 'node:fs/promises'
import path from 'node:path'
import { wslUncDrivePathToWindows } from '../../../../shared/file-access/wsl-paths'
import {
  comparablePathKey,
  isWindowsStylePath,
  normalizeHostFilesystemPath
} from '../descriptor-registry/lsp-project-root-resolver'
import { FILE_OR_REMOTE_URI_SCHEME } from '../process-launch/lsp-file-uri-codec'
import {
  fileUriToHostPath,
  parseWslUncLocation,
  resolveWslLspBoundary,
  type ResolvedWslLspBoundary
} from '../process-launch/wsl-lsp-uri-translator'

const MAX_SYMLINK_HOPS = 40
const URI_SCHEME_PREFIX = /^[A-Za-z][A-Za-z0-9+.-]*:/
const EXTENDED_WINDOWS_PATH_PREFIX = /^\\\\\?\\(?:UNC\\)?/i

export type WorkspaceBoundaryContext = {
  readonly executionHostId: string
  readonly logicalRoot: string
  readonly fsRoot: string
  readonly realRoot: string
  readonly wslBoundary: ResolvedWslLspBoundary | null
}

export type ResolvedWorkspaceTargetPath = {
  readonly logicalPath: string
  readonly fsPath: string
  readonly key: string
}

export type PathContainmentOutcome =
  | { ok: true; target: ResolvedWorkspaceTargetPath }
  | { ok: false; reason: string }

function isErrnoCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

export function stripExtendedWindowsPrefix(rawPath: string): string {
  if (/^\\\\\?\\UNC\\/i.test(rawPath)) {
    return `\\\\${rawPath.slice('\\\\?\\UNC\\'.length)}`
  }
  return EXTENDED_WINDOWS_PATH_PREFIX.test(rawPath)
    ? rawPath.replace(EXTENDED_WINDOWS_PATH_PREFIX, '')
    : rawPath
}

function toFilesystemAccessPath(logicalPath: string): string {
  if (process.platform === 'win32') {
    const wslUnc = parseWslUncLocation(logicalPath)
    const drivePath = wslUnc ? wslUncDrivePathToWindows(logicalPath, wslUnc.distro) : null
    if (drivePath) {
      return drivePath
    }
  }
  return logicalPath
}

function isStrictDescendantKey(candidateKey: string, rootKey: string): boolean {
  if (candidateKey === rootKey) {
    return false
  }
  const prefix = rootKey.endsWith('/') ? rootKey : `${rootKey}/`
  return candidateKey.startsWith(prefix)
}

export function isInsideOrEqualKey(candidateKey: string, rootKey: string): boolean {
  return candidateKey === rootKey || isStrictDescendantKey(candidateKey, rootKey)
}

export function hasForbiddenGitMetadataSegment(targetPath: string, rootPath: string): boolean {
  const targetKey = comparablePathKey(targetPath)
  const rootKey = comparablePathKey(rootPath)
  const prefix = rootKey.endsWith('/') ? rootKey : `${rootKey}/`
  const relativeSlice = targetKey.startsWith(prefix)
    ? targetKey.slice(prefix.length)
    : targetPath.replace(/\\/g, '/')
  return relativeSlice.split('/').some((segment) => segment.toLowerCase() === '.git')
}

function normalizeCandidateHostPath(
  uriOrPath: string,
  boundary: Pick<WorkspaceBoundaryContext, 'logicalRoot' | 'wslBoundary'>
): { ok: true; logicalPath: string } | { ok: false; reason: string } {
  if (!uriOrPath || uriOrPath.includes('\0')) {
    return { ok: false, reason: 'Workspace edit contains an empty or NUL-byte path' }
  }
  const isWindowsDrive = /^[A-Za-z]:[/\\]/.test(uriOrPath)
  if (
    !isWindowsDrive &&
    URI_SCHEME_PREFIX.test(uriOrPath) &&
    !FILE_OR_REMOTE_URI_SCHEME.test(uriOrPath)
  ) {
    return { ok: false, reason: `Unsupported URI scheme in workspace edit: ${uriOrPath}` }
  }

  let rawPath = fileUriToHostPath(uriOrPath)
  if (boundary.wslBoundary && rawPath.startsWith('/') && !rawPath.startsWith('//')) {
    rawPath = boundary.wslBoundary.translator.guestPathToHostPath(path.posix.normalize(rawPath))
  }

  const wslUnc = parseWslUncLocation(rawPath)
  if (wslUnc) {
    const stack: string[] = []
    for (const seg of wslUnc.linuxPath.replace(/\\/g, '/').split('/')) {
      if (!seg || seg === '.') {
        continue
      }
      if (seg === '..') {
        if (stack.length === 0) {
          return { ok: false, reason: `Path escapes WSL root boundary: ${uriOrPath}` }
        }
        stack.pop()
      } else {
        stack.push(seg)
      }
    }
    const cleanLinux = `/${stack.join('/')}`
    return {
      ok: true,
      logicalPath: normalizeHostFilesystemPath(
        `\\\\${wslUnc.authority}\\${wslUnc.distro}${cleanLinux === '/' ? '\\' : cleanLinux.replace(/\//g, '\\')}`
      )
    }
  }

  const pathApi =
    isWindowsStylePath(boundary.logicalRoot) || isWindowsStylePath(rawPath)
      ? path.win32
      : path.posix
  const resolved = pathApi.isAbsolute(rawPath)
    ? pathApi.normalize(rawPath)
    : pathApi.resolve(boundary.logicalRoot, rawPath)
  return { ok: true, logicalPath: normalizeHostFilesystemPath(resolved) }
}

async function resolveSymlinkDestination(linkPath: string): Promise<string | null> {
  const pathApi = isWindowsStylePath(linkPath) ? path.win32 : path.posix
  let current = linkPath
  for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop += 1) {
    try {
      return stripExtendedWindowsPrefix(await realpath(current))
    } catch (error) {
      if (!isErrnoCode(error, 'ENOENT')) {
        return null
      }
    }
    let rawLinkTarget: string
    try {
      rawLinkTarget = await readlink(current)
    } catch {
      return stripExtendedWindowsPrefix(current)
    }
    const parentReal = await realpath(pathApi.dirname(current))
      .then(stripExtendedWindowsPrefix)
      .catch(() => pathApi.dirname(current))
    current = pathApi.isAbsolute(rawLinkTarget)
      ? pathApi.normalize(rawLinkTarget)
      : pathApi.resolve(parentReal, rawLinkTarget)
  }
  return null
}

export async function resolveWorkspaceBoundaryContext(params: {
  workspaceRoot: string
  executionHostId: string
}): Promise<{ ok: true; boundary: WorkspaceBoundaryContext } | { ok: false; reason: string }> {
  const trimmed = params.workspaceRoot.trim()
  if (!trimmed || trimmed.includes('\0')) {
    return { ok: false, reason: 'Workspace root is empty or invalid' }
  }
  const logicalRoot = normalizeHostFilesystemPath(fileUriToHostPath(trimmed))
  const fsRoot = toFilesystemAccessPath(logicalRoot)
  let realRoot: string
  try {
    realRoot = normalizeHostFilesystemPath(stripExtendedWindowsPrefix(await realpath(fsRoot)))
  } catch {
    return { ok: false, reason: `Workspace root does not exist on disk: ${logicalRoot}` }
  }
  return {
    ok: true,
    boundary: {
      executionHostId: params.executionHostId,
      logicalRoot,
      fsRoot,
      realRoot,
      wslBoundary: resolveWslLspBoundary({
        executionHostId: params.executionHostId,
        projectRoot: logicalRoot
      })
    }
  }
}

export async function validateWorkspaceTargetPath(
  uriOrPath: string,
  boundary: WorkspaceBoundaryContext,
  options: { allowWorkspaceRoot?: boolean } = {}
): Promise<PathContainmentOutcome> {
  const normalized = normalizeCandidateHostPath(uriOrPath, boundary)
  if (!normalized.ok) {
    return normalized
  }
  const { logicalPath } = normalized
  const targetKey = comparablePathKey(logicalPath)
  const rootKey = comparablePathKey(boundary.logicalRoot)
  const insideLogical = options.allowWorkspaceRoot
    ? isInsideOrEqualKey(targetKey, rootKey)
    : isStrictDescendantKey(targetKey, rootKey)
  if (!insideLogical) {
    return {
      ok: false,
      reason: `Refusing workspace edit outside workspace boundary: ${logicalPath}`
    }
  }
  if (hasForbiddenGitMetadataSegment(logicalPath, boundary.logicalRoot)) {
    return { ok: false, reason: `Refusing workspace edit targeting .git metadata: ${logicalPath}` }
  }

  const fsTargetPath = toFilesystemAccessPath(logicalPath)
  const pathApi = isWindowsStylePath(fsTargetPath) ? path.win32 : path.posix
  const segments = pathApi
    .relative(boundary.fsRoot, fsTargetPath)
    .split(pathApi.sep)
    .filter((segment) => segment.length > 0 && segment !== '.')

  const realRootKey = comparablePathKey(boundary.realRoot)
  let prefixPath = boundary.fsRoot
  let deepestExistingPath = boundary.fsRoot

  for (const segment of segments) {
    prefixPath = pathApi.join(prefixPath, segment)
    let entryStat: Awaited<ReturnType<typeof lstat>>
    try {
      entryStat = await lstat(prefixPath)
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT') || isErrnoCode(error, 'ENOTDIR')) {
        break
      }
      return { ok: false, reason: `Unable to inspect workspace target path: ${logicalPath}` }
    }
    if (entryStat.isSymbolicLink()) {
      const symlinkTarget = await resolveSymlinkDestination(prefixPath)
      if (!symlinkTarget) {
        return {
          ok: false,
          reason: `Refusing workspace edit through unresolvable symlink: ${logicalPath}`
        }
      }
      const normalizedLink = normalizeHostFilesystemPath(symlinkTarget)
      if (!isInsideOrEqualKey(comparablePathKey(normalizedLink), realRootKey)) {
        return {
          ok: false,
          reason: `Refusing workspace edit escaping workspace via symlink: ${logicalPath}`
        }
      }
      if (hasForbiddenGitMetadataSegment(normalizedLink, boundary.realRoot)) {
        return {
          ok: false,
          reason: `Refusing workspace edit targeting .git metadata via symlink: ${logicalPath}`
        }
      }
    }
    deepestExistingPath = prefixPath
  }

  try {
    const resolvedDeepest = normalizeHostFilesystemPath(
      stripExtendedWindowsPrefix(await realpath(deepestExistingPath))
    )
    if (!isInsideOrEqualKey(comparablePathKey(resolvedDeepest), realRootKey)) {
      return {
        ok: false,
        reason: `Refusing workspace edit whose resolved path escapes workspace: ${logicalPath}`
      }
    }
    if (hasForbiddenGitMetadataSegment(resolvedDeepest, boundary.realRoot)) {
      return {
        ok: false,
        reason: `Refusing workspace edit targeting .git metadata: ${logicalPath}`
      }
    }
  } catch {
    return {
      ok: false,
      reason: `Unable to verify canonical ancestor path inside workspace: ${logicalPath}`
    }
  }

  return { ok: true, target: { logicalPath, fsPath: fsTargetPath, key: targetKey } }
}
