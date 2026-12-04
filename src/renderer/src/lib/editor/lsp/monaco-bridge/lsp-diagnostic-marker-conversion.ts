import type * as Monaco from 'monaco-editor'
import type {
  LspDiagnostic,
  LspDiagnosticSeverity,
  LspDiagnosticTag
} from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { isShadowSiblingUri } from '../../../../../../shared/lsp/uri-mapping/lsp-document-uri-codec'
import type { LspModelContext } from './lsp-model-context-store'
import {
  isPlainRecord,
  isValidLspRange,
  lspRangeToMonaco,
  lspUriToMonacoUri
} from './lsp-monaco-protocol-codec'

export const LSP_MARKER_OWNER_PREFIX = 'lsp:'

export function lspMarkerOwnerForServer(serverId: string): string {
  return `${LSP_MARKER_OWNER_PREFIX}${serverId}`
}

function toMonacoMarkerSeverity(numeric: 1 | 2 | 4 | 8): Monaco.MarkerSeverity {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: 1 (Hint), 2 (Info), 4 (Warning), and 8 (Error) are exact Monaco MarkerSeverity enum values
  return numeric as Monaco.MarkerSeverity
}

export function lspSeverityToMonacoMarkerSeverity(
  severity: LspDiagnosticSeverity | undefined
): Monaco.MarkerSeverity {
  switch (severity) {
    case 1:
    case undefined:
      return toMonacoMarkerSeverity(8)
    case 2:
      return toMonacoMarkerSeverity(4)
    case 3:
      return toMonacoMarkerSeverity(2)
    case 4:
      return toMonacoMarkerSeverity(1)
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
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: 1 (Unnecessary) and 2 (Deprecated) are exact Monaco MarkerTag enum values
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
  const rawRelated = diagnostic.relatedInformation
  let relatedInformation: Monaco.editor.IRelatedInformation[] | undefined
  if (rawRelated && rawRelated.length > 0) {
    const nonShadowRelated = rawRelated.filter((info) => !isShadowSiblingUri(info.location.uri))
    if (nonShadowRelated.length === 0) {
      return null
    }
    relatedInformation = nonShadowRelated.map((info) => {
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
  }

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

export function extractValidPulledDiagnostics(items: readonly unknown[]): LspDiagnostic[] {
  return items.filter(
    (entry): entry is LspDiagnostic =>
      isPlainRecord(entry) && typeof entry.message === 'string' && isValidLspRange(entry.range)
  )
}

export function correlateMarkersWithRawDiagnostics(
  perServer: ReadonlyMap<string, readonly LspDiagnostic[]>,
  context: LspModelContext,
  markers: readonly Monaco.editor.IMarkerData[]
): LspDiagnostic[] {
  const matched: LspDiagnostic[] = []
  for (const marker of markers) {
    for (const diagnostics of perServer.values()) {
      const hit = diagnostics.find((diag) => markerMatchesDiagnostic(marker, diag, context))
      if (hit) {
        matched.push(hit)
        break
      }
    }
  }
  return matched
}
