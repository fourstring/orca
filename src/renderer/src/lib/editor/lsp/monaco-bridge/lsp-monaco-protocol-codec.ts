import type * as Monaco from 'monaco-editor'
import type {
  JsonRpcErrorObject,
  LspPosition,
  LspRange
} from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { parseWslUncPath } from '../../../../../../shared/file-access/wsl-paths'

export const JSON_RPC_METHOD_NOT_FOUND = -32601
export const LSP_REQUEST_CANCELLED = -32800
export const LSP_CONTENT_MODIFIED = -32801
export const LSP_SERVER_CANCELLED = -32802

const WINDOWS_DRIVE_PATH = /^([A-Za-z]):(?:[/\\](.*))?$/
const URI_WINDOWS_DRIVE_PATH = /^\/([A-Za-z])(?::|%3A|%3a)(?:\/(.*))?$/
const FILE_OR_REMOTE_SCHEME = /^(file|vscode-remote):/i

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isValidLspPosition(value: unknown): value is LspPosition {
  return (
    isPlainRecord(value) &&
    typeof value.line === 'number' &&
    Number.isFinite(value.line) &&
    typeof value.character === 'number' &&
    Number.isFinite(value.character)
  )
}

export function isValidLspRange(value: unknown): value is LspRange {
  return isPlainRecord(value) && isValidLspPosition(value.start) && isValidLspPosition(value.end)
}

export function monacoPositionToLsp(position: Monaco.IPosition): LspPosition {
  return {
    line: Math.max(0, position.lineNumber - 1),
    character: Math.max(0, position.column - 1)
  }
}

export function lspPositionToMonaco(position: LspPosition): Monaco.IPosition {
  return {
    lineNumber: Math.max(1, position.line + 1),
    column: Math.max(1, position.character + 1)
  }
}

export function monacoRangeToLsp(range: Monaco.IRange): LspRange {
  return {
    start: {
      line: Math.max(0, range.startLineNumber - 1),
      character: Math.max(0, range.startColumn - 1)
    },
    end: {
      line: Math.max(0, range.endLineNumber - 1),
      character: Math.max(0, range.endColumn - 1)
    }
  }
}

export function lspRangeToMonaco(range: LspRange): Monaco.IRange {
  return {
    startLineNumber: Math.max(1, range.start.line + 1),
    startColumn: Math.max(1, range.start.character + 1),
    endLineNumber: Math.max(1, range.end.line + 1),
    endColumn: Math.max(1, range.end.character + 1)
  }
}

export function isMethodNotFoundError(error?: JsonRpcErrorObject): boolean {
  return error?.code === JSON_RPC_METHOD_NOT_FOUND
}

export function isIgnorableLspError(error?: JsonRpcErrorObject): boolean {
  if (!error) {
    return false
  }
  return (
    error.code === JSON_RPC_METHOD_NOT_FOUND ||
    error.code === LSP_REQUEST_CANCELLED ||
    error.code === LSP_CONTENT_MODIFIED ||
    error.code === LSP_SERVER_CANCELLED
  )
}

export function isAbortOrCancelError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false
  }
  const name = (error as { name?: unknown }).name
  return name === 'AbortError' || name === 'Canceled'
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

function encodePathSegments(posixLikePath: string): string {
  return posixLikePath
    .replace(/\\/g, '/')
    .split('/')
    .map((segment) => (segment.length === 0 ? '' : encodeURIComponent(segment)))
    .join('/')
}

function decodePathSegments(encodedPath: string): string {
  return encodedPath
    .split('/')
    .map((segment) => (segment.length === 0 ? '' : safeDecode(segment)))
    .join('/')
}

function splitUriSuffix(uri: string): { core: string; suffix: string } {
  const queryIdx = uri.indexOf('?')
  const hashIdx = uri.indexOf('#')
  const cutIdx = queryIdx === -1 ? hashIdx : hashIdx === -1 ? queryIdx : Math.min(queryIdx, hashIdx)
  return cutIdx === -1
    ? { core: uri, suffix: '' }
    : { core: uri.slice(0, cutIdx), suffix: uri.slice(cutIdx) }
}

export function filePathToLspUri(filePath: string): string {
  if (FILE_OR_REMOTE_SCHEME.test(filePath)) {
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

export function lspUriToFilePath(uriOrPath: string): string {
  if (!FILE_OR_REMOTE_SCHEME.test(uriOrPath)) {
    const driveMatch = uriOrPath.match(WINDOWS_DRIVE_PATH)
    if (driveMatch) {
      return `${driveMatch[1].toUpperCase()}:\\${(driveMatch[2] ?? '').replace(/\//g, '\\')}`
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
      const decodedUnc = decodePathSegments(rawPathname).replace(/^\/+/, '')
      return `\\\\${decodedUnc.replace(/\//g, '\\')}`
    }
    return decodeLocalPathname(rawPathname)
  }

  const decodedAuthority = safeDecode(rawAuthority)
  if (!decodedAuthority || decodedAuthority.toLowerCase() === 'localhost') {
    return decodeLocalPathname(rawPathname)
  }
  const decodedTail = decodePathSegments(rawPathname).replace(/\//g, '\\')
  return `\\\\${decodedAuthority}${decodedTail.startsWith('\\') ? decodedTail : `\\${decodedTail}`}`
}

function decodeLocalPathname(rawPathname: string): string {
  const driveMatch = rawPathname.match(URI_WINDOWS_DRIVE_PATH)
  if (driveMatch) {
    const drive = driveMatch[1].toUpperCase()
    const rest = driveMatch[2] ? decodePathSegments(driveMatch[2]).replace(/\//g, '\\') : ''
    return `${drive}:\\${rest}`
  }
  return decodePathSegments(rawPathname) || '/'
}

export function normalizeLspUriForMatch(uri: string): string {
  const filePath = lspUriToFilePath(uri)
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

export function lspUriToMonacoUri(monaco: Pick<typeof Monaco, 'Uri'>, uri: string): Monaco.Uri {
  try {
    return monaco.Uri.parse(uri)
  } catch {
    return monaco.Uri.file(lspUriToFilePath(uri))
  }
}

export function lspMarkupToMonacoMarkdown(value: unknown): Monaco.IMarkdownString | undefined {
  if (typeof value === 'string') {
    return value.length > 0 ? { value, isTrusted: false, supportThemeIcons: true } : undefined
  }
  if (!isPlainRecord(value) || typeof value.value !== 'string') {
    return undefined
  }
  if (typeof value.language === 'string') {
    const fenced = `\`\`\`${value.language}\n${value.value}\n\`\`\``
    return { value: fenced, isTrusted: false, supportThemeIcons: true }
  }
  if (value.kind === 'plaintext') {
    return { value: escapeMarkdownPlaintext(value.value), isTrusted: false }
  }
  return { value: value.value, isTrusted: false, supportThemeIcons: true }
}

function escapeMarkdownPlaintext(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!]/g, '\\$&').replace(/\n/g, '  \n')
}

export function lspHoverContentsToMonaco(contents: unknown): Monaco.IMarkdownString[] {
  if (Array.isArray(contents)) {
    const items: Monaco.IMarkdownString[] = []
    for (const entry of contents) {
      const converted = lspMarkupToMonacoMarkdown(entry)
      if (converted) {
        items.push(converted)
      }
    }
    return items
  }
  const single = lspMarkupToMonacoMarkdown(contents)
  return single ? [single] : []
}

export function lspTextEditToMonaco(edit: unknown): Monaco.languages.TextEdit | null {
  if (!isPlainRecord(edit) || !isValidLspRange(edit.range) || typeof edit.newText !== 'string') {
    return null
  }
  return {
    range: lspRangeToMonaco(edit.range),
    text: edit.newText
  }
}
