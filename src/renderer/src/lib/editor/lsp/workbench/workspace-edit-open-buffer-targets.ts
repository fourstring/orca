import type * as Monaco from 'monaco-editor'
import {
  applyUtf16TextEditsPreservingEol,
  normalizeLineEndingsToTarget,
  validateNonOverlappingLspEdits
} from '../../../../../../shared/lsp/workspace-edits/lsp-utf16-text-edits'
import type { LspTextEdit } from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { getDiffViewerMonacoModelPathPrefixes } from '@/components/editor/diff/monaco-view/diff-monaco-model-disposal'
import { resolveEditorModelOwner } from '@/components/editor/model-lifetime/identity/editor-model-owner'
import { editorTabModelUri } from '@/components/editor/save/queue/editor-code-view-tab'
import { hostRouteKey } from '@/runtime/lsp/lsp-runtime-client'
import type { HostRoute } from '@/runtime/rpc/targets/runtime-client-target'
import { useAppStore } from '@/store/index'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { AppState } from '@/store/types'
import { mapLspRangeToModel } from '../monaco-bridge/lsp-adapter-request-dispatch'
import type { LspModelContext } from '../monaco-bridge/lsp-model-context-store'
import {
  isValidLspRange,
  lspRangeToMonaco,
  lspUriToFilePath,
  normalizeLspUriForMatch
} from '../monaco-bridge/lsp-monaco-protocol-codec'
import type { MonacoLspCapabilityRegistry } from '../monaco-bridge/monaco-lsp-capability-registry'

export type OpenBufferModelEntry = {
  readonly model: Monaco.editor.ITextModel
  readonly modelContext: LspModelContext | null
  readonly isVersionAuthoritative: boolean
}

export type ResolvedOpenBufferTarget = {
  readonly targetKey: string
  readonly filePath: string
  readonly models: OpenBufferModelEntry[]
  readonly writableTabs: OpenFile[]
  readonly draftOnlyTabs: OpenFile[]
  readonly isOpenBuffer: boolean
}

export function doesOpenFileMatchRoute(state: AppState, file: OpenFile, route: HostRoute): boolean {
  const owner = resolveEditorModelOwner(file, state)
  if (route.target.kind === 'environment') {
    return (
      owner.environmentId === route.target.environmentId &&
      (!owner.hostId ||
        owner.hostId === route.at ||
        owner.hostId === `runtime:${route.target.environmentId}`)
    )
  }
  return !owner.environmentId && (!owner.hostId || owner.hostId === 'local')
}

function isEditableTabMode(file: OpenFile): boolean {
  return (
    !file.readOnly &&
    !file.csvPreviewOnly &&
    !file.isUntitled &&
    (file.mode === 'edit' || (file.mode === 'diff' && file.diffSource === 'unstaged'))
  )
}

function matchesDiffModifiedPrefix(model: Monaco.editor.ITextModel, prefix: string): boolean {
  const rawUri = model.uri.toString(true)
  const encodedUri = model.uri.toString()
  return (
    rawUri === prefix ||
    rawUri.startsWith(`${prefix}:`) ||
    encodedUri === prefix ||
    encodedUri.startsWith(`${prefix}:`)
  )
}

export function resolveOpenBufferTargetForUri(
  registry: MonacoLspCapabilityRegistry,
  initiatingContext: LspModelContext,
  initiatingModel: Monaco.editor.ITextModel | null,
  documentUri: string
): ResolvedOpenBufferTarget {
  const targetKey = normalizeLspUriForMatch(documentUri)
  const filePath = lspUriToFilePath(documentUri)
  const modelsByUri = new Map<string, OpenBufferModelEntry>()
  const addModel = (
    model: Monaco.editor.ITextModel | null | undefined,
    modelContext: LspModelContext | null,
    isVersionAuthoritative: boolean
  ): void => {
    if (!model || model.isDisposed()) {
      return
    }
    const key = model.uri.toString()
    const existing = modelsByUri.get(key)
    if (!existing || (isVersionAuthoritative && !existing.isVersionAuthoritative)) {
      modelsByUri.set(key, {
        model,
        modelContext: modelContext ?? existing?.modelContext ?? null,
        isVersionAuthoritative: isVersionAuthoritative || Boolean(existing?.isVersionAuthoritative)
      })
    }
  }

  if (
    initiatingModel &&
    !initiatingModel.isDisposed() &&
    !initiatingContext.isShadowDocument &&
    normalizeLspUriForMatch(initiatingContext.documentUri) === targetKey
  ) {
    addModel(initiatingModel, initiatingContext, true)
  }

  for (const entry of registry.modelContexts.findEntriesByDocumentUri(
    documentUri,
    initiatingContext.route
  )) {
    if (entry.context.isShadowDocument) {
      continue
    }
    const model = registry.monaco.editor.getModel(registry.monaco.Uri.parse(entry.modelUri))
    addModel(model, entry.context, true)
  }

  const allModels = registry.monaco.editor.getModels?.() ?? []
  const expectedRouteKey = hostRouteKey(initiatingContext.route)
  for (const candidate of allModels) {
    if (candidate.isDisposed()) {
      continue
    }
    const resolvedCtx = registry.resolveModelLspContext(candidate)
    if (
      resolvedCtx &&
      !resolvedCtx.isShadowDocument &&
      hostRouteKey(resolvedCtx.route) === expectedRouteKey &&
      normalizeLspUriForMatch(resolvedCtx.documentUri) === targetKey
    ) {
      addModel(candidate, resolvedCtx, true)
    }
  }

  const state = useAppStore.getState()
  const writableTabs = (state.openFiles ?? []).filter(
    (file) =>
      isEditableTabMode(file) &&
      normalizeLspUriForMatch(file.filePath) === targetKey &&
      doesOpenFileMatchRoute(state, file, initiatingContext.route)
  )

  for (const tab of writableTabs) {
    const ordinaryUri = editorTabModelUri(state, tab, registry.monaco.Uri)
    const ordinaryModel = registry.monaco.editor.getModel(registry.monaco.Uri.parse(ordinaryUri))
    addModel(ordinaryModel, null, false)

    const { modifiedModelPathPrefix } = getDiffViewerMonacoModelPathPrefixes(tab.id)
    for (const candidate of allModels) {
      if (
        !candidate.isDisposed() &&
        matchesDiffModifiedPrefix(candidate, modifiedModelPathPrefix)
      ) {
        addModel(candidate, null, false)
      }
    }
  }

  const models = [...modelsByUri.values()]
  const draftOnlyTabs =
    models.length === 0
      ? writableTabs.filter((tab) => tab.isDirty && state.editorDrafts[tab.id] !== undefined)
      : []

  return {
    targetKey,
    filePath,
    models,
    writableTabs,
    draftOnlyTabs,
    isOpenBuffer: models.length > 0 || draftOnlyTabs.length > 0
  }
}

export function prevalidateOpenBufferEditBatch(
  target: ResolvedOpenBufferTarget,
  expectedVersion: number | null,
  edits: readonly LspTextEdit[],
  isFirstBatchForTarget: boolean
): string | null {
  for (const edit of edits) {
    if (!isValidLspRange(edit.range) || typeof edit.newText !== 'string') {
      return `Invalid text edit received for ${target.filePath}`
    }
  }
  const overlapCheck = validateNonOverlappingLspEdits(edits)
  if (!overlapCheck.ok) {
    return `${overlapCheck.reason} (${target.filePath})`
  }
  if (expectedVersion !== null && isFirstBatchForTarget && target.models.length > 0) {
    const authoritative = target.models.filter((item) => item.isVersionAuthoritative)
    const toCheck = authoritative.length > 0 ? authoritative : target.models
    for (const entry of toCheck) {
      if (entry.modelContext?.isModelContentSynced && !entry.modelContext.isModelContentSynced()) {
        return `Workspace edit aborted: "${target.filePath}" has unsynced local edits.`
      }
      // Compare against the LSP-synced document version (not Monaco's internal versionId, which diverges after tab re-attach).
      const currentVersion = entry.modelContext?.getSyncedVersion?.() ?? entry.model.getVersionId()
      if (currentVersion !== expectedVersion) {
        return `Workspace edit aborted: "${target.filePath}" changed since the edit was computed (expected v${expectedVersion}, current v${currentVersion}).`
      }
    }
  }
  return null
}

export function applyEditBatchToOpenBufferTarget(
  registry: MonacoLspCapabilityRegistry,
  target: ResolvedOpenBufferTarget,
  edits: readonly LspTextEdit[],
  editSource: string,
  skipModels?: ReadonlySet<Monaco.editor.ITextModel>
): void {
  if (edits.length === 0) {
    return
  }
  const editors = registry.monaco.editor.getEditors?.() ?? []
  let latestValue: string | null = null

  for (const { model, modelContext } of target.models) {
    if (model.isDisposed() || skipModels?.has(model)) {
      continue
    }
    const modelEol: '\r\n' | '\n' =
      typeof model.getEOL === 'function' && model.getEOL() === '\r\n' ? '\r\n' : '\n'
    const operations: Monaco.editor.IIdentifiedSingleEditOperation[] = []
    for (const edit of edits) {
      const rawRange = modelContext
        ? mapLspRangeToModel(modelContext, edit.range)
        : lspRangeToMonaco(edit.range)
      if (!rawRange) {
        continue
      }
      const range =
        typeof model.validateRange === 'function' ? model.validateRange(rawRange) : rawRange
      operations.push({ range, text: normalizeLineEndingsToTarget(edit.newText, modelEol) })
    }
    if (operations.length === 0) {
      continue
    }

    const attachedEditor = editors.find((ed) => ed.getModel() === model)
    if (
      attachedEditor &&
      typeof attachedEditor.pushUndoStop === 'function' &&
      typeof attachedEditor.executeEdits === 'function'
    ) {
      attachedEditor.pushUndoStop()
      attachedEditor.executeEdits(editSource, operations)
      attachedEditor.pushUndoStop()
    } else if (typeof model.pushEditOperations === 'function') {
      model.pushStackElement?.()
      model.pushEditOperations([], operations, () => null)
      model.pushStackElement?.()
    } else {
      const fallback = applyUtf16TextEditsPreservingEol(model.getValue(), edits)
      if (fallback.ok && 'emitEdit' in model && typeof model.emitEdit === 'function') {
        model.emitEdit(fallback.content, operations[0].range, operations[0].text ?? '')
      }
    }
    latestValue = model.getValue()
  }

  const state = useAppStore.getState()
  if (latestValue !== null) {
    for (const tab of target.writableTabs) {
      state.setEditorDraft(tab.id, latestValue)
      state.markFileDirty(tab.id, true)
    }
    return
  }

  if (target.models.length > 0) {
    return
  }

  for (const tab of target.draftOnlyTabs) {
    const currentDraft = state.editorDrafts[tab.id]
    if (currentDraft === undefined) {
      continue
    }
    const applied = applyUtf16TextEditsPreservingEol(currentDraft, edits)
    if (applied.ok) {
      state.setEditorDraft(tab.id, applied.content)
      state.markFileDirty(tab.id, true)
    }
  }
}
