import type * as Monaco from 'monaco-editor'
import { normalizeLspUriForMatch } from '../../../../../../shared/lsp/uri-mapping/lsp-document-uri-codec'
import type {
  LspPosition,
  LspTextDocumentContentChangeEvent
} from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { hostRouteKey, type LspRuntimeClient } from '../../../../runtime/lsp/lsp-runtime-client'
import type { LspModelContext } from '../monaco-bridge/lsp-model-context-store'
import { monacoRangeToLsp } from '../monaco-bridge/lsp-monaco-protocol-codec'

export type LspModeARole = 'primary' | 'secondary'

export type ArbitratedViewRecord = {
  viewId: number
  model: Monaco.editor.ITextModel
  role: LspModeARole
  hasEdited: boolean
  liveContext: LspModelContext
}

export type ArbitratedDocumentEntry = {
  key: string
  scope: { worktree?: string; folderPath?: string; filePath: string; languageId: string }
  route: LspModelContext['route']
  documentUri: string
  version: number
  lastSyncedText: string
  authoritativeViewId: number
  views: Map<number, ArbitratedViewRecord>
  modelContextRefs: Map<string, { count: number; unregister: () => void }>
}

export function makeArbitratedDocumentKey(
  route: LspModelContext['route'],
  documentUri: string
): string {
  return `${hostRouteKey(route)}\0${normalizeLspUriForMatch(documentUri)}`
}

export function offsetAtUtf16Position(text: string, pos: LspPosition): number {
  let line = 0
  let idx = 0
  while (line < pos.line && idx < text.length) {
    const ch = text.charCodeAt(idx)
    idx += ch === 13 && text.charCodeAt(idx + 1) === 10 ? 2 : 1
    if (ch === 13 || ch === 10) {
      line += 1
    }
  }
  return Math.min(text.length, idx + Math.max(0, pos.character))
}

export function applyIncrementalLspTextChanges(
  baseText: string,
  changes: readonly LspTextDocumentContentChangeEvent[]
): string {
  let current = baseText
  for (const change of changes) {
    if (!('range' in change) || !change.range) {
      current = change.text
      continue
    }
    const start = offsetAtUtf16Position(current, change.range.start)
    const end = offsetAtUtf16Position(current, change.range.end)
    current = `${current.slice(0, start)}${change.text}${current.slice(end)}`
  }
  return current
}

export function computeArbitratedContentChanges(
  event: Monaco.editor.IModelContentChangedEvent,
  lastSyncedText: string,
  nextText: string
): LspTextDocumentContentChangeEvent[] {
  const rawChanges: LspTextDocumentContentChangeEvent[] = event.changes.map((change) => ({
    range: monacoRangeToLsp(change.range),
    rangeLength: change.rangeLength,
    text: change.text
  }))
  return rawChanges.length > 0 &&
    applyIncrementalLspTextChanges(lastSyncedText, rawChanges) === nextText
    ? rawChanges
    : [{ text: nextText }]
}

export function buildArbitratedDocumentScope(context: LspModelContext): {
  worktree?: string
  folderPath?: string
  filePath: string
  languageId: string
} {
  return {
    ...(context.worktree ? { worktree: context.worktree } : {}),
    ...(context.folderPath ? { folderPath: context.folderPath } : {}),
    filePath: context.filePath,
    languageId: context.languageId
  }
}

export function createArbitratedEntry(params: {
  key: string
  context: LspModelContext
  model: Monaco.editor.ITextModel
  floorVersion: number
  viewId: number
}): ArbitratedDocumentEntry {
  return {
    key: params.key,
    scope: buildArbitratedDocumentScope(params.context),
    route: params.context.route,
    documentUri: params.context.documentUri,
    version: Math.max(params.floorVersion + 1, params.model.getVersionId(), 1),
    lastSyncedText: params.model.getValue(),
    authoritativeViewId: params.viewId,
    views: new Map(),
    modelContextRefs: new Map()
  }
}

export function selectNextAuthoritativeView(
  entry: ArbitratedDocumentEntry
): ArbitratedViewRecord | undefined {
  const alive = [...entry.views.values()].filter((candidate) => !candidate.model.isDisposed())
  return alive.find((candidate) => candidate.role === 'primary') ?? alive.at(-1)
}

export function retainModelContextRegistration(
  entry: ArbitratedDocumentEntry,
  modelUri: string,
  register: () => () => void
): void {
  const existing = entry.modelContextRefs.get(modelUri)
  if (existing) {
    existing.count += 1
  } else {
    entry.modelContextRefs.set(modelUri, { count: 1, unregister: register() })
  }
}

export function releaseModelContextRegistration(
  entry: ArbitratedDocumentEntry,
  modelUri: string
): void {
  const ref = entry.modelContextRefs.get(modelUri)
  if (ref && --ref.count <= 0) {
    entry.modelContextRefs.delete(modelUri)
    ref.unregister()
  }
}

export function shouldPromotePrimaryViewOnAttach(
  entry: ArbitratedDocumentEntry,
  role: LspModeARole,
  currentText: string
): boolean {
  const currentOwner = entry.views.get(entry.authoritativeViewId)
  return (
    role === 'primary' &&
    currentOwner?.role === 'secondary' &&
    !currentOwner.hasEdited &&
    currentText !== entry.lastSyncedText
  )
}

export function createArbitratedLiveContext(params: {
  context: LspModelContext
  model: Monaco.editor.ITextModel
  modelUri: string
  entry: ArbitratedDocumentEntry
}): {
  liveContext: LspModelContext
  isModelContentSynced: () => boolean
} {
  const { context, model, modelUri, entry } = params
  const isModelContentSynced = (): boolean =>
    !model.isDisposed() && model.getValue() === entry.lastSyncedText
  return {
    isModelContentSynced,
    liveContext: {
      ...context,
      modelUri,
      isShadowDocument: false,
      monacoLanguageId: model.getLanguageId(),
      getSyncedVersion: () => entry.version,
      isModelContentSynced,
      beforeDispatchRequest: () => isModelContentSynced()
    }
  }
}

export function resolveArbitratedSavePlan(params: {
  entry: ArbitratedDocumentEntry
  modelText: string
  savedText: string
  isAsyncSnapshot?: boolean
  savedVersion?: number
}): {
  staleSnapshot: boolean
  needsFullChange: boolean
  committedVersion: number
} {
  const { entry, modelText, savedText, isAsyncSnapshot, savedVersion } = params
  const hasNewerModelEdit = isAsyncSnapshot === true && modelText !== savedText
  const hasNewerSyncedEdit =
    savedVersion !== undefined && entry.version > savedVersion && entry.lastSyncedText !== savedText
  const staleSnapshot = hasNewerModelEdit || hasNewerSyncedEdit
  if (staleSnapshot) {
    const priorVersion = Math.max(0, entry.version - 1)
    return {
      staleSnapshot: true,
      needsFullChange: false,
      committedVersion:
        savedVersion !== undefined ? Math.min(savedVersion, priorVersion) : priorVersion
    }
  }
  const needsFullChange = savedText !== entry.lastSyncedText
  return {
    staleSnapshot: false,
    needsFullChange,
    committedVersion: needsFullChange ? entry.version + 1 : entry.version
  }
}

export function dispatchArbitratedSave(params: {
  entry: ArbitratedDocumentEntry
  viewRecord: ArbitratedViewRecord
  model: Monaco.editor.ITextModel
  client: Pick<LspRuntimeClient, 'syncDocument' | 'supportsStaleSaveVersion'>
  publishFullChange: (savedText: string) => void
  text?: string
  isAsyncSnapshot?: boolean
  savedVersion?: number
}): void {
  const {
    entry,
    viewRecord,
    model,
    client,
    publishFullChange,
    text,
    isAsyncSnapshot,
    savedVersion
  } = params
  const modelText = model.getValue()
  const savedText = text ?? modelText
  const plan = resolveArbitratedSavePlan({
    entry,
    modelText,
    savedText,
    isAsyncSnapshot,
    savedVersion
  })
  if (plan.staleSnapshot) {
    if (client.supportsStaleSaveVersion?.(entry.route) === false) {
      return
    }
  } else {
    viewRecord.hasEdited = false
    entry.authoritativeViewId = viewRecord.viewId
    if (plan.needsFullChange) {
      publishFullChange(savedText)
    }
  }
  const includeSavedVersion = plan.staleSnapshot || savedVersion !== undefined
  void client
    .syncDocument(
      entry.route,
      {
        ...entry.scope,
        documentUri: entry.documentUri,
        syncKind: 'save',
        version: plan.committedVersion,
        ...(includeSavedVersion ? { savedVersion: plan.committedVersion } : {}),
        text: savedText
      },
      plan.staleSnapshot ? { isStaleSave: true } : undefined
    )
    .catch(() => undefined)
}

export function refreshSyncedViewsAfterPublish(params: {
  entry: ArbitratedDocumentEntry
  authoritativeViewId: number
  pullDiagnosticsForModel: (model: Monaco.editor.ITextModel) => Promise<void>
  refreshSemanticTokens: () => void
}): void {
  let shouldRefreshSemanticTokens = false
  for (const candidate of params.entry.views.values()) {
    if (
      !candidate.model.isDisposed() &&
      candidate.model.getValue() === params.entry.lastSyncedText
    ) {
      void params.pullDiagnosticsForModel(candidate.model)
      if (candidate.viewId !== params.authoritativeViewId || !candidate.hasEdited) {
        shouldRefreshSemanticTokens = true
      }
    }
  }
  if (shouldRefreshSemanticTokens) {
    params.refreshSemanticTokens()
  }
}
