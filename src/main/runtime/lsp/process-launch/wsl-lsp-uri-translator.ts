import {
  isDrvfsLinuxPath,
  toWindowsWslDrivePath,
  toWindowsWslUncPath
} from '../../../../shared/file-access/wsl-paths'
import {
  FILE_OR_REMOTE_URI_SCHEME,
  fileUriToHostPath,
  hostPathToFileUri,
  isPlainObjectRecord,
  isShadowDocumentUriOrPath,
  parseWslExecutionHostDistro,
  parseWslUncLocation,
  safeDecodeUriComponent,
  splitUriSuffix,
  type ParsedWslUncLocation,
  type WslUncAuthority
} from './lsp-file-uri-codec'

export {
  fileUriToHostPath,
  hostPathToFileUri,
  isShadowDocumentUriOrPath,
  parseWslExecutionHostDistro,
  parseWslUncLocation,
  type ParsedWslUncLocation,
  type WslUncAuthority
}

export type WslLspUriTranslator = {
  readonly distro: string
  readonly authority: WslUncAuthority
  hostPathToGuestPath(hostPath: string): string
  guestPathToHostPath(guestPath: string): string
  hostUriToGuestUri(uri: string): string
  guestUriToHostUri(uri: string): string
  rewriteHostToGuestPayload<T>(payload: T): T
  rewriteGuestToHostPayload<T>(payload: T): T
}

export type ResolvedWslLspBoundary = {
  readonly distro: string
  readonly authority: WslUncAuthority
  readonly linuxProjectRoot: string
  readonly translator: WslLspUriTranslator
}

const URI_FIELD_NAMES = new Set([
  'uri',
  'targetUri',
  'rootUri',
  'oldUri',
  'newUri',
  'scopeUri',
  'baseUri'
])
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const WINDOWS_DRIVE_PATH = /^([A-Za-z]):(?:[/\\](.*))?$/

function formatWslHostUncPath(
  linuxPath: string,
  distro: string,
  authority: WslUncAuthority
): string {
  const localhostPath = toWindowsWslUncPath(linuxPath, distro)
  return authority === 'wsl$'
    ? `\\\\wsl$${localhostPath.slice('\\\\wsl.localhost'.length)}`
    : localhostPath
}

export function createWslLspUriTranslator(options: {
  distro: string
  authority?: WslUncAuthority
  hostWorkspaceRoot?: string
}): WslLspUriTranslator {
  const distro = options.distro
  const authority: WslUncAuthority = options.authority ?? 'wsl.localhost'
  const workspaceUnc = options.hostWorkspaceRoot
    ? parseWslUncLocation(options.hostWorkspaceRoot)
    : null
  const preserveUncDrvfsRoot =
    workspaceUnc && isDrvfsLinuxPath(workspaceUnc.linuxPath)
      ? workspaceUnc.linuxPath.replace(/\/+$/, '')
      : null

  const hostPathToGuestPath = (hostPath: string): string => {
    const unc = parseWslUncLocation(hostPath)
    if (unc && unc.distro.toLowerCase() === distro.toLowerCase()) {
      return unc.linuxPath
    }
    const driveMatch = hostPath.match(WINDOWS_DRIVE_PATH)
    if (driveMatch) {
      const drive = driveMatch[1].toLowerCase()
      const tail = (driveMatch[2] ?? '').replace(/\\/g, '/')
      return tail ? `/mnt/${drive}/${tail}` : `/mnt/${drive}`
    }
    return hostPath
  }

  const guestPathToHostPath = (guestPath: string): string => {
    if (!guestPath.startsWith('/')) {
      return guestPath
    }
    if (
      preserveUncDrvfsRoot &&
      (guestPath === preserveUncDrvfsRoot || guestPath.startsWith(`${preserveUncDrvfsRoot}/`))
    ) {
      return formatWslHostUncPath(guestPath, distro, authority)
    }
    const drivePath = toWindowsWslDrivePath(guestPath)
    if (drivePath) {
      return drivePath
    }
    return formatWslHostUncPath(guestPath, distro, authority)
  }

  const hostUriToGuestUri = (uri: string): string => {
    if (!FILE_OR_REMOTE_URI_SCHEME.test(uri)) {
      return uri
    }
    const { suffix } = splitUriSuffix(uri)
    const guestPath = hostPathToGuestPath(fileUriToHostPath(uri))
    return `${hostPathToFileUri(guestPath)}${suffix}`
  }

  const guestUriToHostUri = (uri: string): string => {
    if (!FILE_OR_REMOTE_URI_SCHEME.test(uri)) {
      return uri
    }
    const { suffix } = splitUriSuffix(uri)
    const hostPath = guestPathToHostPath(fileUriToHostPath(uri))
    return `${hostPathToFileUri(hostPath)}${suffix}`
  }

  return {
    distro,
    authority,
    hostPathToGuestPath,
    guestPathToHostPath,
    hostUriToGuestUri,
    guestUriToHostUri,
    rewriteHostToGuestPayload: <T>(payload: T): T =>
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Rewriting string URI/path fields preserves the structural shape of JSON-RPC payload T.
      rewriteUnknownPayload(payload, hostUriToGuestUri, hostPathToGuestPath, 0) as T,
    rewriteGuestToHostPayload: <T>(payload: T): T =>
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Rewriting string URI/path fields preserves the structural shape of JSON-RPC payload T.
      rewriteUnknownPayload(payload, guestUriToHostUri, guestPathToHostPath, 0) as T
  }
}

function rewriteUnknownPayload(
  value: unknown,
  mapUri: (uri: string) => string,
  mapPath: (filePath: string) => string,
  depth: number
): unknown {
  if (depth === 0 && typeof value === 'string' && FILE_OR_REMOTE_URI_SCHEME.test(value)) {
    return mapUri(value)
  }
  if (depth > 32 || value === null || value === undefined || typeof value !== 'object') {
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => rewriteUnknownPayload(item, mapUri, mapPath, depth + 1))
  }
  if (!isPlainObjectRecord(value)) {
    return value
  }
  const out: Record<string, unknown> = {}
  for (const [key, entryValue] of Object.entries(value)) {
    if (UNSAFE_OBJECT_KEYS.has(key)) {
      continue
    }
    if (URI_FIELD_NAMES.has(key) && typeof entryValue === 'string') {
      out[key] = mapUri(entryValue)
    } else if (
      key === 'target' &&
      typeof entryValue === 'string' &&
      FILE_OR_REMOTE_URI_SCHEME.test(entryValue)
    ) {
      out[key] = mapUri(entryValue)
    } else if (key === 'rootPath' && typeof entryValue === 'string') {
      out[key] = mapPath(entryValue)
    } else if (key === 'changes' && isPlainObjectRecord(entryValue)) {
      const mappedChanges: Record<string, unknown> = {}
      for (const [docUri, edits] of Object.entries(entryValue)) {
        if (!UNSAFE_OBJECT_KEYS.has(docUri)) {
          mappedChanges[mapUri(docUri)] = rewriteUnknownPayload(edits, mapUri, mapPath, depth + 1)
        }
      }
      out[key] = mappedChanges
    } else {
      out[key] = rewriteUnknownPayload(entryValue, mapUri, mapPath, depth + 1)
    }
  }
  return out
}

export function resolveWslLspBoundary(params: {
  executionHostId: string
  projectRoot: string
  hostPlatform?: NodeJS.Platform
}): ResolvedWslLspBoundary | null {
  const platform = params.hostPlatform ?? process.platform
  if (platform !== 'win32') {
    return null
  }
  const unc = parseWslUncLocation(params.projectRoot)
  if (unc) {
    const translator = createWslLspUriTranslator({
      distro: unc.distro,
      authority: unc.authority,
      hostWorkspaceRoot: params.projectRoot
    })
    return {
      distro: unc.distro,
      authority: unc.authority,
      linuxProjectRoot: unc.linuxPath,
      translator
    }
  }
  const directWslMatch = safeDecodeUriComponent(params.executionHostId.trim()).match(/^wsl:(.+)$/i)
  if (directWslMatch) {
    const distro = directWslMatch[1].trim()
    if (distro) {
      const translator = createWslLspUriTranslator({
        distro,
        authority: 'wsl.localhost',
        hostWorkspaceRoot: params.projectRoot
      })
      return {
        distro,
        authority: 'wsl.localhost',
        linuxProjectRoot: translator.hostPathToGuestPath(params.projectRoot),
        translator
      }
    }
  }
  return null
}
