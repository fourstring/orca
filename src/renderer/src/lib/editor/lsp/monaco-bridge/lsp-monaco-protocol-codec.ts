import type * as Monaco from 'monaco-editor'
import type {
  JsonRpcErrorObject,
  LspPosition,
  LspRange
} from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  filePathToLspUri,
  lspUriToFilePath,
  normalizeLspUriForMatch
} from '../../../../../../shared/lsp/uri-mapping/lsp-document-uri-codec'

export { filePathToLspUri, lspUriToFilePath, normalizeLspUriForMatch }

export const JSON_RPC_METHOD_NOT_FOUND = -32601
export const LSP_REQUEST_CANCELLED = -32800
export const LSP_CONTENT_MODIFIED = -32801
export const LSP_SERVER_CANCELLED = -32802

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
  const name = 'name' in error ? error.name : undefined
  return name === 'AbortError' || name === 'Canceled'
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
