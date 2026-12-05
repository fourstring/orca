import { parseWslUncPath } from '../../file-access/wsl-paths'

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

export const WINDOWS_DRIVE_PATH = /^([A-Za-z]):(?:[/\\](.*))?$/
export const URI_WINDOWS_DRIVE_PATH = /^\/([A-Za-z])(?::|%3A|%3a)(?:\/(.*))?$/
export const FILE_OR_REMOTE_SCHEME = /^(file|vscode-remote):/i
export const DIFF_URI_SCHEME = /^diff:\/\//i

export function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment.replace(/%[0-9A-Fa-f]{2}/g, (seq) => {
      try {
        return decodeURIComponent(seq)
      } catch {
        return seq
      }
    })
  }
}

export function splitUriSuffix(uri: string): { core: string; suffix: string } {
  const q = uri.indexOf('?')
  const h = uri.indexOf('#')
  const cut = q === -1 ? h : h === -1 ? q : Math.min(q, h)
  return cut === -1
    ? { core: uri, suffix: '' }
    : { core: uri.slice(0, cut), suffix: uri.slice(cut) }
}

export function encodePathSegments(posixLikePath: string): string {
  return posixLikePath
    .replace(/\\/g, '/')
    .split('/')
    .map((segment) => (segment.length === 0 ? '' : encodeURIComponent(segment)))
    .join('/')
}

export function decodePathSegments(encodedPath: string): string {
  return encodedPath
    .split('/')
    .map((segment) => (segment.length === 0 ? '' : safeDecode(segment)))
    .join('/')
}

export function decodeLocalPathname(rawPathname: string): string {
  const driveMatch = rawPathname.match(URI_WINDOWS_DRIVE_PATH)
  if (driveMatch) {
    const drive = driveMatch[1].toUpperCase()
    const rest = driveMatch[2] ? decodePathSegments(driveMatch[2]).replace(/\//g, '\\') : ''
    return `${drive}:\\${rest}`
  }
  return decodePathSegments(rawPathname) || '/'
}

export function encodeManagedUriToken(value: string): string {
  if (value.length === 0) {
    return '~-'
  }
  const bytes = utf8Encoder.encode(value)
  let out = ''
  for (const byte of bytes) {
    const isUnreservedLower =
      (byte >= 97 && byte <= 122) ||
      (byte >= 48 && byte <= 57) ||
      byte === 45 ||
      byte === 46 ||
      byte === 95
    out += isUnreservedLower ? String.fromCharCode(byte) : `~${byte.toString(16).padStart(2, '0')}`
  }
  return out
}

export function decodeManagedUriToken(token: string): string {
  if (token === '~-') {
    return ''
  }
  const bytes: number[] = []
  for (let i = 0; i < token.length; i += 1) {
    if (
      token[i] === '~' &&
      i + 2 < token.length &&
      /^[0-9a-f]{2}$/i.test(token.slice(i + 1, i + 3))
    ) {
      bytes.push(Number.parseInt(token.slice(i + 1, i + 3), 16))
      i += 2
    } else {
      bytes.push(token.charCodeAt(i))
    }
  }
  return utf8Decoder.decode(new Uint8Array(bytes))
}

export function encodeShadowRevisionToken(revisionKey: string): string {
  if (revisionKey.length === 0) {
    return '.-'
  }
  const bytes = utf8Encoder.encode(revisionKey)
  let out = ''
  for (const byte of bytes) {
    const isSafe =
      (byte >= 97 && byte <= 122) ||
      (byte >= 65 && byte <= 90) ||
      (byte >= 48 && byte <= 57) ||
      byte === 45
    out += isSafe ? String.fromCharCode(byte) : `.${byte.toString(16).padStart(2, '0')}`
  }
  return out
}

export function decodeShadowRevisionToken(token: string): string {
  if (token === '.-') {
    return ''
  }
  const bytes: number[] = []
  for (let i = 0; i < token.length; i += 1) {
    if (
      token[i] === '.' &&
      i + 2 < token.length &&
      /^[0-9a-f]{2}$/i.test(token.slice(i + 1, i + 3))
    ) {
      bytes.push(Number.parseInt(token.slice(i + 1, i + 3), 16))
      i += 2
    } else {
      bytes.push(token.charCodeAt(i))
    }
  }
  return utf8Decoder.decode(new Uint8Array(bytes))
}

export function filePathToLspUri(filePath: string): string {
  if (FILE_OR_REMOTE_SCHEME.test(filePath) || DIFF_URI_SCHEME.test(filePath)) {
    const { suffix } = splitUriSuffix(filePath)
    return `${filePathToLspUri(lspUriToFilePath(filePath))}${suffix}`
  }
  const wsl = parseWslUncPath(filePath)
  if (wsl) {
    const prefix = filePath.slice(0, 16).replace(/\\/g, '/').toLowerCase()
    const authority = prefix.startsWith('//wsl$/') ? 'wsl$' : 'wsl.localhost'
    const encodedTail = wsl.linuxPath === '/' ? '/' : encodePathSegments(wsl.linuxPath)
    return `file://${authority}/${encodeURIComponent(wsl.distro)}${encodedTail}`
  }
  if ((filePath.startsWith('\\\\') || filePath.startsWith('//')) && !/^[/\\]{3}/.test(filePath)) {
    const normalized = filePath.slice(2).replace(/\\/g, '/')
    const slashIdx = normalized.indexOf('/')
    const authority = slashIdx === -1 ? normalized : normalized.slice(0, slashIdx)
    const rest = slashIdx === -1 ? '/' : normalized.slice(slashIdx)
    return `file://${authority}${encodePathSegments(rest)}`
  }
  const driveMatch = filePath.match(WINDOWS_DRIVE_PATH)
  if (driveMatch) {
    const drive = driveMatch[1].toLowerCase()
    const rest = driveMatch[2] ? encodePathSegments(driveMatch[2]) : ''
    return `file:///${drive}:/${rest}`
  }
  const posixPath = filePath.startsWith('/') ? filePath : `/${filePath}`
  return `file://${encodePathSegments(posixPath)}`
}

export function decodeDiffPathname(pathKind: string, rawPathname: string): string {
  if (pathKind === 'unc') {
    const decodedUnc = decodePathSegments(rawPathname).replace(/^\/+/, '')
    return `\\\\${decodedUnc.replace(/\//g, '\\')}`
  }
  if (pathKind === 'local') {
    return decodeLocalPathname(rawPathname)
  }
  if (pathKind === 'rel') {
    return decodePathSegments(rawPathname).replace(/^\/+/, '')
  }
  return ''
}

export function lspUriToFilePath(uriOrPath: string): string {
  if (DIFF_URI_SCHEME.test(uriOrPath)) {
    const { core } = splitUriSuffix(uriOrPath)
    const withoutScheme = core.slice('diff://'.length)
    const slashIdx = withoutScheme.indexOf('/')
    if (slashIdx !== -1) {
      const parts = withoutScheme.slice(0, slashIdx).split(':')
      if (parts.length === 5) {
        return decodeDiffPathname(parts[4], withoutScheme.slice(slashIdx))
      }
    }
    return uriOrPath
  }
  if (!FILE_OR_REMOTE_SCHEME.test(uriOrPath)) {
    const driveMatch = uriOrPath.match(WINDOWS_DRIVE_PATH)
    return driveMatch
      ? `${driveMatch[1].toUpperCase()}:\\${(driveMatch[2] ?? '').replace(/\//g, '\\')}`
      : uriOrPath
  }
  const { core } = splitUriSuffix(uriOrPath)
  const isRemote = /^vscode-remote:/i.test(core)
  const withoutScheme = core.replace(/^(file|vscode-remote):\/\//i, '')
  const slashIdx = withoutScheme.indexOf('/')
  const rawAuthority = slashIdx === -1 ? withoutScheme : withoutScheme.slice(0, slashIdx)
  const rawPathname = slashIdx === -1 ? '/' : withoutScheme.slice(slashIdx)

  if (isRemote) {
    if (rawAuthority.toLowerCase().endsWith('-unc')) {
      const decodedUnc = decodePathSegments(rawPathname).replace(/^\/+/, '')
      return `\\\\${decodedUnc.replace(/\//g, '\\')}`
    }
    return decodeLocalPathname(rawPathname)
  }

  const decodedAuthority = safeDecode(rawAuthority)
  if (!decodedAuthority || decodedAuthority.toLowerCase() === 'localhost') {
    return decodeLocalPathname(rawPathname)
  }
  const lowerAuthority = decodedAuthority.toLowerCase()
  const canonicalAuthority =
    lowerAuthority === 'wsl.localhost'
      ? 'wsl.localhost'
      : lowerAuthority === 'wsl$'
        ? 'wsl$'
        : decodedAuthority
  const decodedTail = decodePathSegments(rawPathname).replace(/\//g, '\\')
  return `\\\\${canonicalAuthority}${decodedTail.startsWith('\\') ? decodedTail : `\\${decodedTail}`}`
}

export function normalizeLspUriForMatch(uri: string): string {
  // Comparison key only: NFC aligns macOS NFD picker paths with LSP NFC URIs (#10832).
  const filePath = lspUriToFilePath(uri).normalize('NFC')
  const wsl = parseWslUncPath(filePath)
  if (wsl) {
    const tail = /^\/mnt\/[a-zA-Z](?:\/|$)/.test(wsl.linuxPath)
      ? wsl.linuxPath.toLowerCase()
      : wsl.linuxPath
    return `wsl://${wsl.distro.toLowerCase()}${tail === '/' ? '' : tail.replace(/\/+$/, '')}`
  }
  const slashed = filePath.replace(/\\/g, '/')
  if (WINDOWS_DRIVE_PATH.test(slashed) || slashed.startsWith('//')) {
    return (slashed.length > 3 ? slashed.replace(/\/+$/, '') : slashed).toLowerCase()
  }
  return slashed.length > 1 ? slashed.replace(/\/+$/, '') : slashed
}

export function findOwnedDiffUriPrefix(
  uriString: string,
  ownedPrefixes: ReadonlySet<string>,
  bounds: { shortestPrefixLength: number; longestPrefixLength: number }
): string | undefined {
  if (ownedPrefixes.has(uriString)) {
    return uriString
  }
  for (
    let boundary = uriString.indexOf(':');
    boundary !== -1 && boundary <= bounds.longestPrefixLength;
    boundary = uriString.indexOf(':', boundary + 1)
  ) {
    if (
      boundary >= bounds.shortestPrefixLength &&
      ownedPrefixes.has(uriString.slice(0, boundary))
    ) {
      return uriString.slice(0, boundary)
    }
  }
  return undefined
}
