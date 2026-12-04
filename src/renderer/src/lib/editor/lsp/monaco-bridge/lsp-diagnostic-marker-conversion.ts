import type * as Monaco from 'monaco-editor'
import type {
  LspDiagnostic,
  LspDiagnosticSeverity,
  LspDiagnosticTag
} from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { LspModelContext } from './lsp-model-context-store'
import { lspRangeToMonaco, lspUriToMonacoUri } from './lsp-monaco-protocol-codec'

export const LSP_MARKER_OWNER_PREFIX = 'lsp:'

export function lspMarkerOwnerForServer(serverId: string): string {
  return `${LSP_MARKER_OWNER_PREFIX}${serverId}`
}

export function lspSeverityToMonacoMarkerSeverity(
  severity: LspDiagnosticSeverity | undefined
): Monaco.MarkerSeverity {
  switch (severity) {
    case 1:
      return 8 as Monaco.MarkerSeverity
    case 2:
      return 4 as Monaco.MarkerSeverity
    case 3:
      return 2 as Monaco.MarkerSeverity
    case 4:
      return 1 as Monaco.MarkerSeverity
    default:
      return 8 as Monaco.MarkerSeverity
  }
}

export function lspTagsToMonacoMarkerTags(
  tags: readonly LspDiagnosticTag[] | undefined
): Monaco.MarkerTag[] | undefined {
  if (!tags || tags.length === 0) {
    return undefined
  }
  const mapped: Monaco.MarkerTag[] = []
  for (const tag of tags) {
    if (tag === 1 || tag === 2) {
      mapped.push(tag as Monaco.MarkerTag)
    }
  }
  return mapped.length > 0 ? mapped : undefined
}

export function convertLspDiagnosticToMarker(
  monaco: Pick<typeof Monaco, 'Uri'>,
  diagnostic: LspDiagnostic,
  context: LspModelContext,
  resolveOpenModelUri: (documentUri: string, context: LspModelContext) => Monaco.Uri
): Monaco.editor.IMarkerData | null {
  const range = context.mapRangeFromLsp
    ? context.mapRangeFromLsp(diagnostic.range)
    : lspRangeToMonaco(diagnostic.range)
  if (!range) {
    return null
  }
  const codeStr = diagnostic.code !== undefined ? String(diagnostic.code) : undefined
  const code =
    codeStr !== undefined && diagnostic.codeDescription?.href
      ? { value: codeStr, target: lspUriToMonacoUri(monaco, diagnostic.codeDescription.href) }
      : codeStr
  const tags = lspTagsToMonacoMarkerTags(diagnostic.tags)
  const relatedInformation = diagnostic.relatedInformation?.length
    ? diagnostic.relatedInformation.map((info) => {
        const relatedRange = lspRangeToMonaco(info.location.range)
        return {
          resource: resolveOpenModelUri(info.location.uri, context),
          message: info.message,
          startLineNumber: relatedRange.startLineNumber,
          startColumn: relatedRange.startColumn,
          endLineNumber: relatedRange.endLineNumber,
          endColumn: relatedRange.endColumn
        }
      })
    : undefined

  return {
    severity: lspSeverityToMonacoMarkerSeverity(diagnostic.severity),
    message: diagnostic.message,
    startLineNumber: range.startLineNumber,
    startColumn: range.startColumn,
    endLineNumber: range.endLineNumber,
    endColumn: range.endColumn,
    ...(diagnostic.source ? { source: diagnostic.source } : {}),
    ...(code !== undefined ? { code } : {}),
    ...(tags ? { tags } : {}),
    ...(relatedInformation ? { relatedInformation } : {})
  }
}

export function markerMatchesDiagnostic(
  marker: Monaco.editor.IMarkerData,
  diagnostic: LspDiagnostic,
  context: LspModelContext
): boolean {
  const range = context.mapRangeFromLsp
    ? context.mapRangeFromLsp(diagnostic.range)
    : lspRangeToMonaco(diagnostic.range)
  if (!range) {
    return false
  }
  return (
    marker.message === diagnostic.message &&
    marker.startLineNumber === range.startLineNumber &&
    marker.startColumn === range.startColumn &&
    marker.endLineNumber === range.endLineNumber &&
    marker.endColumn === range.endColumn
  )
}
