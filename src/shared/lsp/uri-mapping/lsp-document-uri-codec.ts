import {
  decodeDiffPathname,
  decodeManagedUriToken,
  decodeShadowRevisionToken,
  DIFF_URI_SCHEME,
  encodeManagedUriToken,
  encodePathSegments,
  encodeShadowRevisionToken,
  FILE_OR_REMOTE_SCHEME,
  filePathToLspUri,
  findOwnedDiffUriPrefix,
  lspUriToFilePath,
  normalizeLspUriForMatch,
  safeDecode,
  splitUriSuffix,
  WINDOWS_DRIVE_PATH
} from './lsp-file-path-uri-encoding'

export {
  decodeManagedUriToken,
  encodeManagedUriToken,
  filePathToLspUri,
  findOwnedDiffUriPrefix,
  lspUriToFilePath,
  normalizeLspUriForMatch
}

export type ManagedDiffSide = 'original' | 'modified' | 'section-original' | 'section-modified'
export type ManagedDiffPathKind = 'local' | 'unc' | 'rel' | 'empty'

export type ManagedDiffModelUriInput = {
  side: ManagedDiffSide
  ownerKey: string
  slotKey: string
  generationSuffix?: string
  filePath?: string
}

export type DecodedManagedDiffModelUri = {
  side: ManagedDiffSide
  ownerKey: string
  slotKey: string
  generationSuffix: string
  pathKind: ManagedDiffPathKind
  filePath: string
}

export type DecodedShadowSiblingUri = {
  directoryPath: string
  directoryUri: string
  shadowFilePath: string
  shadowUri: string
  extension: string
  revisionHash: string
  revisionKey: string
}

export type ParsedLspDocumentUri =
  | { kind: 'file'; uri: string; filePath: string }
  | {
      kind: 'vscode-remote'
      uri: string
      authority: string
      filePath: string
      isOrcaOwned: boolean
    }
  | ({ kind: 'diff'; uri: string } & DecodedManagedDiffModelUri)
  | ({ kind: 'shadow'; uri: string } & DecodedShadowSiblingUri)

const ORCA_OWNED_AUTHORITY = /^[0-9a-f]{16}(?:-unc)?$/i
const SHADOW_BASENAME_RE = /^\.__orca_lsp_rev_([A-Za-z0-9_%.-]+)__(.*)$/
const COMPOUND_EXTENSIONS = ['.d.ts', '.d.mts', '.d.cts']

export function computeShadowRevisionHash(filePath: string, snapshotIdentity: string): string {
  const input = `${filePath}\0${snapshotIdentity}`
  let a = 0x811c9dc5
  let b = 0x01000193
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i)
    a = Math.imul(a ^ code, 0x01000193) >>> 0
    b = Math.imul(b ^ code, 0x811c9dc5) >>> 0
  }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0')
}

export function encodeDiffViewerModelPathPrefix(
  side: 'original' | 'modified',
  ownerKey: string
): string {
  return `diff://${side}:${encodeManagedUriToken(ownerKey)}`
}

export function encodeManagedDiffModelUri(input: ManagedDiffModelUriInput): string {
  const ownerToken = encodeManagedUriToken(input.ownerKey)
  const slotToken = encodeManagedUriToken(input.slotKey)
  const genToken = encodeManagedUriToken(input.generationSuffix ?? '')
  const rawPath = input.filePath ?? ''
  if (!rawPath) {
    return `diff://${input.side}:${ownerToken}:${slotToken}:${genToken}:empty/diff`
  }
  const hostPath = FILE_OR_REMOTE_SCHEME.test(rawPath) ? lspUriToFilePath(rawPath) : rawPath
  if ((hostPath.startsWith('\\\\') || hostPath.startsWith('//')) && !/^[/\\]{3}/.test(hostPath)) {
    const uncSlashed = hostPath.replace(/^[/\\]{2}/, '/').replace(/\\/g, '/')
    return `diff://${input.side}:${ownerToken}:${slotToken}:${genToken}:unc${encodePathSegments(uncSlashed)}`
  }
  const driveMatch = hostPath.match(WINDOWS_DRIVE_PATH)
  if (driveMatch) {
    const tail = driveMatch[2] ? encodePathSegments(driveMatch[2]) : ''
    return `diff://${input.side}:${ownerToken}:${slotToken}:${genToken}:local/${driveMatch[1].toLowerCase()}:/${tail}`
  }
  if (hostPath.startsWith('/')) {
    return `diff://${input.side}:${ownerToken}:${slotToken}:${genToken}:local${encodePathSegments(hostPath)}`
  }
  const relSlashed = `/${hostPath.replace(/\\/g, '/').replace(/^\/+/, '')}`
  return `diff://${input.side}:${ownerToken}:${slotToken}:${genToken}:rel${encodePathSegments(relSlashed)}`
}

export function isManagedDiffModelUri(uri: string): boolean {
  return DIFF_URI_SCHEME.test(uri)
}

/** Decodes a managed `diff://` URI; pass standard `uri.toString()` rather than `toString(true)` when paths contain `%XX`. */
export function decodeManagedDiffModelUri(uri: string): DecodedManagedDiffModelUri | null {
  if (!DIFF_URI_SCHEME.test(uri)) {
    return null
  }
  const { core } = splitUriSuffix(uri)
  const withoutScheme = core.slice('diff://'.length)
  const slashIdx = withoutScheme.indexOf('/')
  if (slashIdx === -1) {
    return null
  }
  const authorityParts = withoutScheme.slice(0, slashIdx).split(':')
  const rawPathname = withoutScheme.slice(slashIdx)
  if (authorityParts.length !== 5) {
    return null
  }
  const [side, ownerToken, slotToken, genToken, pathKind] = authorityParts
  if (
    (side !== 'original' &&
      side !== 'modified' &&
      side !== 'section-original' &&
      side !== 'section-modified') ||
    (pathKind !== 'local' && pathKind !== 'unc' && pathKind !== 'rel' && pathKind !== 'empty')
  ) {
    return null
  }
  return {
    side,
    ownerKey: decodeManagedUriToken(ownerToken),
    slotKey: decodeManagedUriToken(slotToken),
    generationSuffix: decodeManagedUriToken(genToken),
    pathKind,
    filePath: decodeDiffPathname(pathKind, rawPathname)
  }
}

function splitDirectoryAndExtension(hostPath: string): {
  directoryPath: string
  sep: '/' | '\\'
  extension: string
} {
  const sep: '/' | '\\' = hostPath.includes('\\') || WINDOWS_DRIVE_PATH.test(hostPath) ? '\\' : '/'
  const trimmed = hostPath.length > 3 ? hostPath.replace(/[/\\]+$/, '') : hostPath
  const lastSep = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  const directoryPath =
    lastSep === -1
      ? '.'
      : lastSep === 0
        ? trimmed[0]
        : /^[A-Za-z]:$/.test(trimmed.slice(0, lastSep))
          ? `${trimmed.slice(0, lastSep)}\\`
          : trimmed.slice(0, lastSep)
  const basename = lastSep === -1 ? trimmed : trimmed.slice(lastSep + 1)
  const lowerBase = basename.toLowerCase()
  const compound = COMPOUND_EXTENSIONS.find(
    (ext) => lowerBase.endsWith(ext) && basename.length > ext.length
  )
  if (compound) {
    return { directoryPath, sep, extension: basename.slice(basename.length - compound.length) }
  }
  const dotIdx = basename.lastIndexOf('.')
  return { directoryPath, sep, extension: dotIdx > 0 ? basename.slice(dotIdx) : '' }
}

export function encodeShadowSiblingUri(params: {
  filePath: string
  revisionKey: string
}): DecodedShadowSiblingUri {
  const hostPath = FILE_OR_REMOTE_SCHEME.test(params.filePath)
    ? lspUriToFilePath(params.filePath)
    : params.filePath
  const { directoryPath, sep, extension } = splitDirectoryAndExtension(hostPath)
  const revisionHash = encodeShadowRevisionToken(params.revisionKey)
  const shadowBase = `.__orca_lsp_rev_${revisionHash}__${extension}`
  const shadowFilePath =
    directoryPath.endsWith('/') || directoryPath.endsWith('\\')
      ? `${directoryPath}${shadowBase}`
      : `${directoryPath}${sep}${shadowBase}`
  return {
    directoryPath,
    directoryUri: filePathToLspUri(directoryPath),
    shadowFilePath,
    shadowUri: filePathToLspUri(shadowFilePath),
    extension,
    revisionHash,
    revisionKey: params.revisionKey
  }
}

export function isShadowSiblingUri(uriOrPath: string): boolean {
  return decodeShadowSiblingUri(uriOrPath) !== null
}

export function decodeShadowSiblingUri(uriOrPath: string): DecodedShadowSiblingUri | null {
  const hostPath = FILE_OR_REMOTE_SCHEME.test(uriOrPath) ? lspUriToFilePath(uriOrPath) : uriOrPath
  const lastSep = Math.max(hostPath.lastIndexOf('/'), hostPath.lastIndexOf('\\'))
  const basename = lastSep === -1 ? hostPath : hostPath.slice(lastSep + 1)
  const match = basename.match(SHADOW_BASENAME_RE)
  if (!match) {
    return null
  }
  const directoryPath =
    lastSep === -1
      ? '.'
      : lastSep === 0
        ? '/'
        : /^[A-Za-z]:$/.test(hostPath.slice(0, lastSep))
          ? `${hostPath.slice(0, lastSep)}\\`
          : hostPath.slice(0, lastSep)
  const revisionHash = match[1]
  const extension = match[2]
  return {
    directoryPath,
    directoryUri: filePathToLspUri(directoryPath),
    shadowFilePath: hostPath,
    shadowUri: filePathToLspUri(hostPath),
    extension,
    revisionHash,
    revisionKey: decodeShadowRevisionToken(revisionHash)
  }
}

export function parseLspDocumentUri(uri: string): ParsedLspDocumentUri {
  const diff = decodeManagedDiffModelUri(uri)
  if (diff) {
    return { kind: 'diff', uri, ...diff }
  }
  const shadow = decodeShadowSiblingUri(uri)
  if (shadow) {
    return { kind: 'shadow', uri, ...shadow }
  }
  if (/^vscode-remote:/i.test(uri)) {
    const { core } = splitUriSuffix(uri)
    const withoutScheme = core.slice('vscode-remote://'.length)
    const slashIdx = withoutScheme.indexOf('/')
    const authority = safeDecode(slashIdx === -1 ? withoutScheme : withoutScheme.slice(0, slashIdx))
    return {
      kind: 'vscode-remote',
      uri,
      authority,
      filePath: lspUriToFilePath(uri),
      isOrcaOwned: ORCA_OWNED_AUTHORITY.test(authority)
    }
  }
  const filePath = lspUriToFilePath(uri)
  return { kind: 'file', uri: filePathToLspUri(filePath), filePath }
}

export function encodeParsedLspDocumentUri(parsed: ParsedLspDocumentUri): string {
  if (parsed.kind === 'diff') {
    return encodeManagedDiffModelUri(parsed)
  }
  if (parsed.kind === 'shadow') {
    return parsed.shadowUri
  }
  if (parsed.kind === 'vscode-remote' && !parsed.isOrcaOwned) {
    const driveMatch = parsed.filePath.match(WINDOWS_DRIVE_PATH)
    const pathname = driveMatch
      ? `/${driveMatch[1].toLowerCase()}:/${driveMatch[2] ? encodePathSegments(driveMatch[2]) : ''}`
      : encodePathSegments(
          parsed.filePath.startsWith('/') ? parsed.filePath : `/${parsed.filePath}`
        )
    const encodedAuthority = encodeURIComponent(parsed.authority)
      .replace(/%2B/gi, '+')
      .replace(/%3A/gi, ':')
    return `vscode-remote://${encodedAuthority}${pathname}`
  }
  return filePathToLspUri(parsed.filePath)
}
