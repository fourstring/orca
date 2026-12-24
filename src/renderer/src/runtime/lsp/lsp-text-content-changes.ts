import type {
  LspPosition,
  LspSyncDocumentParams,
  LspTextDocumentContentChangeEvent
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { LspOpenDocumentRegistration } from './lsp-open-document-registry'

export const resolveTrackedLspDocText = (entry: LspOpenDocumentRegistration): string | undefined =>
  entry.getText ? entry.getText() : entry.text

export function buildReplayOpenSyncParams(
  entry: LspOpenDocumentRegistration,
  versionOverride?: number
): LspSyncDocumentParams {
  const resolvedText = entry.getText ? entry.getText() : entry.text
  return {
    ...(entry.worktree ? { worktree: entry.worktree } : {}),
    ...(entry.folderPath ? { folderPath: entry.folderPath } : {}),
    ...(entry.isShadowDocument !== undefined ? { isShadowDocument: entry.isShadowDocument } : {}),
    filePath: entry.filePath,
    languageId: entry.languageId,
    documentUri: entry.documentUri,
    syncKind: 'open',
    version: versionOverride ?? entry.version,
    ...(resolvedText !== undefined ? { text: resolvedText } : {})
  }
}

export function buildReplayDirtyChangeSyncParams(
  entry: LspOpenDocumentRegistration,
  openVersion: number
): LspSyncDocumentParams {
  const resolvedText = entry.getText ? entry.getText() : entry.text
  return {
    ...(entry.worktree ? { worktree: entry.worktree } : {}),
    ...(entry.folderPath ? { folderPath: entry.folderPath } : {}),
    ...(entry.isShadowDocument !== undefined ? { isShadowDocument: entry.isShadowDocument } : {}),
    filePath: entry.filePath,
    languageId: entry.languageId,
    documentUri: entry.documentUri,
    syncKind: 'change',
    ...(entry.version > openVersion ? { version: entry.version } : {}),
    contentChanges: [{ text: resolvedText ?? '' }]
  }
}

function offsetAtUtf16Position(text: string, position: LspPosition): number {
  let line = 0
  let index = 0
  while (line < position.line && index < text.length) {
    const ch = text.charCodeAt(index)
    if (ch === 13 || ch === 10) {
      index += ch === 13 && text.charCodeAt(index + 1) === 10 ? 2 : 1
      line += 1
    } else {
      index += 1
    }
  }
  return Math.min(text.length, index + Math.max(0, position.character))
}

export function applyLspContentChanges(
  initialText: string | undefined,
  changes: readonly LspTextDocumentContentChangeEvent[] | undefined
): string | undefined {
  if (!changes || changes.length === 0) {
    return initialText
  }
  let current = initialText
  for (const change of changes) {
    if (!('range' in change) || !change.range) {
      current = change.text
      continue
    }
    if (current === undefined) {
      continue
    }
    const start = offsetAtUtf16Position(current, change.range.start)
    const end = offsetAtUtf16Position(current, change.range.end)
    current = `${current.slice(0, start)}${change.text}${current.slice(end)}`
  }
  return current
}

export function isRangeOnlyLspSyncChange(params: LspSyncDocumentParams): boolean {
  return (
    params.syncKind === 'change' &&
    params.text === undefined &&
    Boolean(
      params.contentChanges &&
      params.contentChanges.length > 0 &&
      params.contentChanges.every((change) => 'range' in change && Boolean(change.range))
    )
  )
}

export function isFullTextLspSyncChange(params: LspSyncDocumentParams): boolean {
  return (
    params.syncKind === 'change' &&
    (params.text !== undefined ||
      Boolean(params.contentChanges?.some((change) => !('range' in change) || !change.range)))
  )
}
