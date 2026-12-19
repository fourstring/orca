import { parseExecutionHostId } from '../../../../shared/execution-host/execution-host'
import { parseWslUncPath } from '../../../../shared/file-access/wsl-paths'

export type WslUncAuthority = 'wsl.localhost' | 'wsl$'

export type ParsedWslUncLocation = {
  distro: string
  linuxPath: string
  authority: WslUncAuthority
}

const WINDOWS_DRIVE_PATH = /^([A-Za-z]):(?:[/\\](.*))?$/
const URI_WINDOWS_DRIVE_PATH = /^\/([A-Za-z])(?::|%3A|%3a)(?:\/(.*))?$/
export const FILE_OR_REMOTE_URI_SCHEME = /^(file|vscode-remote):/i
const SHADOW_SIBLING_SEGMENT = /(?:^|[/\\])\.__orca_lsp_rev_[A-Za-z0-9_%.-]+__[^/\\]*$/

export function isShadowDocumentUriOrPath(value: string): boolean {
  return SHADOW_SIBLING_SEGMENT.test(value)
}

export function isPlainObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function safeDecodeUriComponent(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

export function splitUriSuffix(uri: string): { core: string; suffix: string } {
  const queryIdx = uri.indexOf('?')
  const hashIdx = uri.indexOf('#')
  const cutIdx = queryIdx === -1 ? hashIdx : hashIdx === -1 ? queryIdx : Math.min(queryIdx, hashIdx)
  return cutIdx === -1
    ? { core: uri, suffix: '' }
    : { core: uri.slice(0, cutIdx), suffix: uri.slice(cutIdx) }
}

export function parseWslUncLocation(pathValue: string): ParsedWslUncLocation | null {
  const parsed = parseWslUncPath(pathValue)
  if (!parsed) {
    return null
  }
  const normalizedPrefix = pathValue.slice(0, 16).replace(/\\/g, '/').toLowerCase()
  const authority: WslUncAuthority = normalizedPrefix.startsWith('//wsl$/')
    ? 'wsl$'
    : 'wsl.localhost'
  return { distro: parsed.distro, linuxPath: parsed.linuxPath, authority }
}

export function parseWslExecutionHostDistro(
  executionHostId: string | null | undefined
): string | null {
  const trimmed = executionHostId?.trim()
  if (!trimmed) {
    return null
  }
  const directDecoded = safeDecodeUriComponent(trimmed)
  const directMatch = directDecoded.match(/^wsl:(.+)$/i)
  if (directMatch) {
    return directMatch[1].trim() || null
  }
  const parsedHost = parseExecutionHostId(trimmed)
  if (parsedHost?.kind === 'runtime') {
    const runtimeMatch = parsedHost.environmentId.match(/^wsl:(.+)$/i)
    if (runtimeMatch) {
      return runtimeMatch[1].trim() || null
    }
  }
  return null
}

function encodeUriPathSegments(posixLikePath: string): string {
  return posixLikePath
    .replace(/\\/g, '/')
    .split('/')
    .map((segment) => (segment.length === 0 ? '' : encodeURIComponent(segment)))
    .join('/')
}

function decodeUriPathSegments(encodedPath: string): string {
  return encodedPath
    .split('/')
    .map((segment) => (segment.length === 0 ? '' : safeDecodeUriComponent(segment)))
    .join('/')
}

function decodeLocalPathnameToHostPath(rawPathname: string): string {
  const driveMatch = rawPathname.match(URI_WINDOWS_DRIVE_PATH)
  if (driveMatch) {
    const drive = driveMatch[1].toUpperCase()
    const rest = driveMatch[2] ? decodeUriPathSegments(driveMatch[2]).replace(/\//g, '\\') : ''
    return `${drive}:\\${rest}`
  }
  return decodeUriPathSegments(rawPathname) || '/'
}

export function hostPathToFileUri(filePath: string): string {
  if (FILE_OR_REMOTE_URI_SCHEME.test(filePath)) {
    const { suffix } = splitUriSuffix(filePath)
    return `${hostPathToFileUri(fileUriToHostPath(filePath))}${suffix}`
  }
  const wslUnc = parseWslUncLocation(filePath)
  if (wslUnc) {
    const encodedTail = wslUnc.linuxPath === '/' ? '/' : encodeUriPathSegments(wslUnc.linuxPath)
    return `file://${wslUnc.authority}/${encodeURIComponent(wslUnc.distro)}${encodedTail}`
  }
  if (
    (filePath.startsWith('\\\\') || filePath.startsWith('//')) &&
    filePath.length > 2 &&
    filePath[2] !== '/' &&
    filePath[2] !== '\\'
  ) {
    const normalized = filePath.slice(2).replace(/\\/g, '/')
    const slashIdx = normalized.indexOf('/')
    const authority = slashIdx === -1 ? normalized : normalized.slice(0, slashIdx)
    const rest = slashIdx === -1 ? '/' : normalized.slice(slashIdx)
    return `file://${authority}${encodeUriPathSegments(rest)}`
  }
  const driveMatch = filePath.match(WINDOWS_DRIVE_PATH)
  if (driveMatch) {
    const drive = driveMatch[1].toLowerCase()
    const rest = driveMatch[2] ? encodeUriPathSegments(driveMatch[2]) : ''
    return `file:///${drive}:/${rest}`
  }
  const posixPath = filePath.startsWith('/') ? filePath : `/${filePath}`
  return `file://${encodeUriPathSegments(posixPath)}`
}

export function fileUriToHostPath(uriOrPath: string): string {
  if (!FILE_OR_REMOTE_URI_SCHEME.test(uriOrPath)) {
    const driveMatch = uriOrPath.match(WINDOWS_DRIVE_PATH)
    if (driveMatch) {
      const tail = (driveMatch[2] ?? '').replace(/\//g, '\\')
      return `${driveMatch[1].toUpperCase()}:\\${tail}`
    }
    return uriOrPath
  }
  const { core } = splitUriSuffix(uriOrPath)
  const isRemote = /^vscode-remote:/i.test(core)
  const withoutScheme = core.replace(/^(file|vscode-remote):\/\//i, '')
  const slashIdx = withoutScheme.indexOf('/')
  const rawAuthority = slashIdx === -1 ? withoutScheme : withoutScheme.slice(0, slashIdx)
  const rawPathname = slashIdx === -1 ? '/' : withoutScheme.slice(slashIdx)

  if (isRemote) {
    if (rawAuthority.toLowerCase().endsWith('-unc')) {
      const decodedUnc = decodeUriPathSegments(rawPathname).replace(/^\/+/, '')
      return `\\\\${decodedUnc.replace(/\//g, '\\')}`
    }
    return decodeLocalPathnameToHostPath(rawPathname)
  }

  const decodedAuthority = safeDecodeUriComponent(rawAuthority)
  if (!decodedAuthority || decodedAuthority.toLowerCase() === 'localhost') {
    return decodeLocalPathnameToHostPath(rawPathname)
  }

  const lowerAuthority = decodedAuthority.toLowerCase()
  const canonicalAuthority =
    lowerAuthority === 'wsl.localhost'
      ? 'wsl.localhost'
      : lowerAuthority === 'wsl$'
        ? 'wsl$'
        : decodedAuthority
  const decodedTail = decodeUriPathSegments(rawPathname).replace(/\//g, '\\')
  return `\\\\${canonicalAuthority}${decodedTail.startsWith('\\') ? decodedTail : `\\${decodedTail}`}`
}
