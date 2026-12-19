import type * as Monaco from 'monaco-editor'
import type {
  LspChangeAnnotation,
  LspDocumentChange,
  LspWorkspaceEdit,
  LspWorkspaceEditPrecondition
} from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { hostRouteKey } from '@/runtime/lsp/lsp-runtime-client'
import { useAppStore } from '@/store/index'
import type { LspModelContext } from '../monaco-bridge/lsp-model-context-store'
import {
  lspUriToFilePath,
  normalizeLspUriForMatch
} from '../monaco-bridge/lsp-monaco-protocol-codec'
import type { MonacoLspCapabilityRegistry } from '../monaco-bridge/monaco-lsp-capability-registry'
import { doesOpenFileMatchRoute } from './workspace-edit-open-buffer-targets'

/**
 * Per LSP 3.17 WorkspaceEdit specification, when `documentChanges` is present,
 * legacy `changes` MUST be ignored so servers emitting both never double-apply edits.
 */
export function collectOrderedWorkspaceChanges(edit: LspWorkspaceEdit): LspDocumentChange[] {
  if (edit.documentChanges !== undefined) {
    return [...edit.documentChanges]
  }
  if (!edit.changes) {
    return []
  }
  return Object.entries(edit.changes).map(([uri, edits]) => ({
    textDocument: { uri, version: null },
    edits
  }))
}

export function collectConfirmationAnnotations(
  edit: LspWorkspaceEdit,
  ordered: readonly LspDocumentChange[]
): LspChangeAnnotation[] {
  const annotationsMap = edit.changeAnnotations
  if (!annotationsMap) {
    return []
  }
  const referencedIds = new Set<string>()
  for (const op of ordered) {
    if ('kind' in op) {
      if (op.annotationId) {
        referencedIds.add(op.annotationId)
      }
      continue
    }
    for (const textEdit of op.edits) {
      if ('annotationId' in textEdit && typeof textEdit.annotationId === 'string') {
        referencedIds.add(textEdit.annotationId)
      }
    }
  }

  const candidateIds = referencedIds.size > 0 ? [...referencedIds] : Object.keys(annotationsMap)
  const confirmations: LspChangeAnnotation[] = []
  for (const id of candidateIds) {
    const ann = annotationsMap[id]
    if (ann?.needsConfirmation === true) {
      confirmations.push(ann)
    }
  }
  return confirmations
}

type UriHistoryStep =
  | { kind: 'rename'; fromUri: string; fromKey: string; toKey: string }
  | { kind: 'delete'; targetKey: string; recursive: boolean }

function stripTrailingSlash(value: string): string {
  return value.length > 1 ? value.replace(/\/+$/, '') : value
}

function isSameOrDescendantKey(candidateKey: string, ancestorKey: string): boolean {
  return candidateKey === ancestorKey || candidateKey.startsWith(`${ancestorKey}/`)
}

export class VirtualOpenUriRemapper {
  private readonly history: UriHistoryStep[] = []

  recordRename(oldUri: string, newUri: string): void {
    const fromKey = stripTrailingSlash(normalizeLspUriForMatch(oldUri))
    const toKey = stripTrailingSlash(normalizeLspUriForMatch(newUri))
    if (fromKey !== toKey) {
      this.history.push({ kind: 'rename', fromUri: stripTrailingSlash(oldUri), fromKey, toKey })
    }
  }

  recordDelete(uri: string, recursive: boolean): void {
    const targetKey = stripTrailingSlash(normalizeLspUriForMatch(uri))
    this.history.push({ kind: 'delete', targetKey, recursive })
  }

  /**
   * Maps a URI at the current point in `documentChanges` back to its pre-transaction URI
   * (supporting file renames, directory prefix renames `dir1/sub/a.ts -> dir2/sub/a.ts`,
   * and chained renames), or returns `null` if the path was moved away or deleted.
   */
  resolveInitialOpenUri(currentUri: string): string | null {
    let curUri = stripTrailingSlash(currentUri)
    let curKey = stripTrailingSlash(normalizeLspUriForMatch(curUri))

    for (let i = this.history.length - 1; i >= 0; i -= 1) {
      const step = this.history[i]
      if (step.kind === 'delete') {
        if (
          curKey === step.targetKey ||
          (step.recursive && curKey.startsWith(`${step.targetKey}/`))
        ) {
          return null
        }
        continue
      }
      if (curKey === step.toKey) {
        curUri = step.fromUri
        curKey = step.fromKey
      } else if (curKey.startsWith(`${step.toKey}/`)) {
        const suffix = curKey.slice(step.toKey.length)
        curUri = `${step.fromUri}${suffix}`
        curKey = `${step.fromKey}${suffix}`
      } else if (isSameOrDescendantKey(curKey, step.fromKey)) {
        return null
      }
    }
    return curUri
  }

  collectInitialOpenBufferPathsMatchingOrUnder(
    registry: MonacoLspCapabilityRegistry,
    initiatingContext: LspModelContext,
    initiatingModel: Monaco.editor.ITextModel | null,
    currentTargetUri: string
  ): string[] {
    const initialPrefixUri = this.resolveInitialOpenUri(currentTargetUri)
    if (!initialPrefixUri) {
      return []
    }
    const prefixKey = stripTrailingSlash(normalizeLspUriForMatch(initialPrefixUri))
    const matchedPaths = new Set<string>()
    const expectedRoute = hostRouteKey(initiatingContext.route)

    if (
      initiatingModel &&
      !initiatingModel.isDisposed() &&
      !initiatingContext.isShadowDocument &&
      isSameOrDescendantKey(
        stripTrailingSlash(normalizeLspUriForMatch(initiatingContext.documentUri)),
        prefixKey
      )
    ) {
      matchedPaths.add(
        initiatingContext.filePath || lspUriToFilePath(initiatingContext.documentUri)
      )
    }

    for (const entry of registry.modelContexts.getAllEntries()) {
      if (
        !entry.context.isShadowDocument &&
        hostRouteKey(entry.context.route) === expectedRoute &&
        isSameOrDescendantKey(
          stripTrailingSlash(normalizeLspUriForMatch(entry.context.documentUri)),
          prefixKey
        )
      ) {
        matchedPaths.add(entry.context.filePath || lspUriToFilePath(entry.context.documentUri))
      }
    }

    const state = useAppStore.getState()
    for (const tab of state.openFiles ?? []) {
      if (
        !tab.readOnly &&
        !tab.csvPreviewOnly &&
        !tab.isUntitled &&
        doesOpenFileMatchRoute(state, tab, initiatingContext.route) &&
        isSameOrDescendantKey(stripTrailingSlash(normalizeLspUriForMatch(tab.filePath)), prefixKey)
      ) {
        matchedPaths.add(tab.filePath)
      }
    }
    return [...matchedPaths]
  }
}

export function collectEditorBaselinePreconditions(
  context: LspModelContext,
  ordered: readonly LspDocumentChange[]
): LspWorkspaceEditPrecondition[] {
  const state = useAppStore.getState()
  const eligibleTabs = (state.openFiles ?? []).filter(
    (tab) =>
      !tab.isUntitled &&
      typeof tab.lastKnownDiskSignature === 'string' &&
      doesOpenFileMatchRoute(state, tab, context.route)
  )
  if (eligibleTabs.length === 0) {
    return []
  }

  const exactOpKeys = new Set<string>()
  const prefixOpKeys: string[] = []
  for (const op of ordered) {
    if ('kind' in op) {
      if (op.kind === 'create') {
        exactOpKeys.add(stripTrailingSlash(normalizeLspUriForMatch(op.uri)))
      } else if (op.kind === 'rename') {
        prefixOpKeys.push(stripTrailingSlash(normalizeLspUriForMatch(op.oldUri)))
        exactOpKeys.add(stripTrailingSlash(normalizeLspUriForMatch(op.newUri)))
      } else {
        prefixOpKeys.push(stripTrailingSlash(normalizeLspUriForMatch(op.uri)))
      }
    } else if (op.edits.length > 0) {
      exactOpKeys.add(stripTrailingSlash(normalizeLspUriForMatch(op.textDocument.uri)))
    }
  }

  const byPath = new Map<string, LspWorkspaceEditPrecondition>()
  for (const tab of eligibleTabs) {
    const tabKey = stripTrailingSlash(normalizeLspUriForMatch(tab.filePath))
    const touched =
      exactOpKeys.has(tabKey) ||
      prefixOpKeys.some((prefix) => isSameOrDescendantKey(tabKey, prefix))
    if (touched && tab.lastKnownDiskSignature) {
      byPath.set(tab.filePath, {
        filePath: tab.filePath,
        expectedSha256: tab.lastKnownDiskSignature
      })
    }
  }
  return [...byPath.values()]
}

export function mergeWorkspaceEditPreconditions(
  baseline: readonly LspWorkspaceEditPrecondition[],
  provider: readonly LspWorkspaceEditPrecondition[],
  explicit: readonly LspWorkspaceEditPrecondition[]
): LspWorkspaceEditPrecondition[] {
  const byKey = new Map<string, LspWorkspaceEditPrecondition>()
  for (const item of [...baseline, ...provider, ...explicit]) {
    byKey.set(normalizeLspUriForMatch(item.filePath), item)
  }
  return [...byKey.values()]
}

export function snapshotOpenBufferModelVersions(
  batches: readonly {
    target: { filePath: string; models: { model: Monaco.editor.ITextModel }[] }
  }[]
): Map<Monaco.editor.ITextModel, { versionId: number; filePath: string }> {
  const versions = new Map<Monaco.editor.ITextModel, { versionId: number; filePath: string }>()
  for (const batch of batches) {
    for (const { model } of batch.target.models) {
      if (!model.isDisposed() && !versions.has(model)) {
        versions.set(model, { versionId: model.getVersionId(), filePath: batch.target.filePath })
      }
    }
  }
  return versions
}

export function findConcurrentlyChangedModels(
  snapshot: ReadonlyMap<Monaco.editor.ITextModel, { versionId: number; filePath: string }>
): { models: Set<Monaco.editor.ITextModel>; paths: string[] } {
  const models = new Set<Monaco.editor.ITextModel>()
  const paths = new Set<string>()
  for (const [model, expected] of snapshot.entries()) {
    if (model.isDisposed() || model.getVersionId() !== expected.versionId) {
      models.add(model)
      paths.add(expected.filePath)
    }
  }
  return { models, paths: [...paths] }
}
