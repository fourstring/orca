import type * as Monaco from 'monaco-editor'
import { isShadowSiblingUri } from '../../../../../../shared/lsp/uri-mapping/lsp-document-uri-codec'
import type {
  LspChangeAnnotation,
  LspTextEdit,
  LspWorkspaceEdit
} from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  mapLspRangeToModel,
  resolveNavigationTargetUri,
  type LspAdapterRuntimeDeps
} from './lsp-adapter-request-dispatch'
import type { LspModelContext } from './lsp-model-context-store'
import {
  isPlainRecord,
  isValidLspRange,
  lspRangeToMonaco,
  normalizeLspUriForMatch
} from './lsp-monaco-protocol-codec'
import {
  installMonacoCustomBulkEditInterceptor,
  type OrcaCustomWorkspaceEdit
} from '../workbench/monaco-custom-bulk-edit-interceptor'

export function stripShadowUrisFromWorkspaceEdit(edit: LspWorkspaceEdit): LspWorkspaceEdit | null {
  let nextChanges: Record<string, LspTextEdit[]> | undefined
  if (edit.changes) {
    for (const [uri, edits] of Object.entries(edit.changes)) {
      if (!isShadowSiblingUri(uri)) {
        nextChanges ??= {}
        nextChanges[uri] = edits
      }
    }
  }
  let nextDocumentChanges: LspWorkspaceEdit['documentChanges'] | undefined
  if (edit.documentChanges) {
    const filtered = edit.documentChanges.filter((change) => {
      if ('kind' in change) {
        if (change.kind === 'rename') {
          return !isShadowSiblingUri(change.oldUri) && !isShadowSiblingUri(change.newUri)
        }
        return !isShadowSiblingUri(change.uri)
      }
      return !isShadowSiblingUri(change.textDocument.uri)
    })
    if (filtered.length > 0) {
      nextDocumentChanges = filtered
    }
  }
  if (!nextChanges && !nextDocumentChanges) {
    return null
  }
  return {
    ...(nextChanges ? { changes: nextChanges } : {}),
    ...(nextDocumentChanges ? { documentChanges: nextDocumentChanges } : {}),
    ...(edit.changeAnnotations ? { changeAnnotations: edit.changeAnnotations } : {})
  }
}

export function parseLspWorkspaceEdit(value: unknown): LspWorkspaceEdit | null {
  if (!isPlainRecord(value)) {
    return null
  }
  const hasChanges = isPlainRecord(value.changes)
  const hasDocumentChanges = Array.isArray(value.documentChanges)
  if (!hasChanges && !hasDocumentChanges) {
    return null
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: verified plain object with changes record or documentChanges array; per-edit entries are validated downstream
  return stripShadowUrisFromWorkspaceEdit(value as LspWorkspaceEdit)
}

export function isComplexWorkspaceEdit(
  edit: LspWorkspaceEdit,
  currentDocumentUri: string
): boolean {
  const currentKey = normalizeLspUriForMatch(currentDocumentUri)
  if (edit.documentChanges !== undefined) {
    for (const change of edit.documentChanges) {
      if (
        'kind' in change ||
        change.textDocument.version !== null ||
        normalizeLspUriForMatch(change.textDocument.uri) !== currentKey
      ) {
        return true
      }
    }
    return false
  }
  if (edit.changes) {
    for (const uri of Object.keys(edit.changes)) {
      if (normalizeLspUriForMatch(uri) !== currentKey) {
        return true
      }
    }
  }
  return false
}

function toMonacoTextEdits(
  deps: LspAdapterRuntimeDeps,
  context: LspModelContext,
  targetLspUri: string,
  edits: readonly LspTextEdit[]
): Monaco.languages.IWorkspaceTextEdit[] {
  if (isShadowSiblingUri(targetLspUri)) {
    return []
  }
  const sameDoc =
    normalizeLspUriForMatch(targetLspUri) === normalizeLspUriForMatch(context.documentUri)
  const resource = resolveNavigationTargetUri(deps, context, targetLspUri)
  const result: Monaco.languages.IWorkspaceTextEdit[] = []
  for (const edit of edits) {
    if (!isValidLspRange(edit.range) || typeof edit.newText !== 'string') {
      continue
    }
    const range = sameDoc ? mapLspRangeToModel(context, edit.range) : lspRangeToMonaco(edit.range)
    if (range) {
      result.push({
        resource,
        versionId: undefined,
        textEdit: { range, text: edit.newText }
      })
    }
  }
  return result
}

export function convertLspWorkspaceEditToMonaco(
  deps: LspAdapterRuntimeDeps,
  context: LspModelContext,
  rawEdit: LspWorkspaceEdit,
  options: { singleModelOnly?: boolean } = {}
): Monaco.languages.WorkspaceEdit {
  const edit = stripShadowUrisFromWorkspaceEdit(rawEdit)
  if (!edit) {
    return { edits: [] }
  }
  const monacoEdits: (Monaco.languages.IWorkspaceTextEdit | Monaco.languages.IWorkspaceFileEdit)[] =
    []
  const currentKey = normalizeLspUriForMatch(context.documentUri)

  if (edit.documentChanges !== undefined) {
    for (const change of edit.documentChanges) {
      if ('kind' in change) {
        if (options.singleModelOnly) {
          continue
        }
        if (change.kind === 'create') {
          monacoEdits.push({
            newResource: resolveNavigationTargetUri(deps, context, change.uri),
            options: change.options
          })
        } else if (change.kind === 'rename') {
          monacoEdits.push({
            oldResource: resolveNavigationTargetUri(deps, context, change.oldUri),
            newResource: resolveNavigationTargetUri(deps, context, change.newUri),
            options: change.options
          })
        } else if (change.kind === 'delete') {
          monacoEdits.push({
            oldResource: resolveNavigationTargetUri(deps, context, change.uri),
            options: change.options
          })
        }
        continue
      }
      if (
        options.singleModelOnly &&
        normalizeLspUriForMatch(change.textDocument.uri) !== currentKey
      ) {
        continue
      }
      monacoEdits.push(...toMonacoTextEdits(deps, context, change.textDocument.uri, change.edits))
    }
    return { edits: monacoEdits }
  }

  if (edit.changes) {
    for (const [uri, textEdits] of Object.entries(edit.changes)) {
      if (options.singleModelOnly && normalizeLspUriForMatch(uri) !== currentKey) {
        continue
      }
      monacoEdits.push(...toMonacoTextEdits(deps, context, uri, textEdits))
    }
  }
  return { edits: monacoEdits }
}

function findFirstConfirmationAnnotation(edit: LspWorkspaceEdit): LspChangeAnnotation | null {
  if (!edit.changeAnnotations) {
    return null
  }
  for (const annotation of Object.values(edit.changeAnnotations)) {
    if (annotation.needsConfirmation === true) {
      return annotation
    }
  }
  return null
}

/**
 * Delegates complex/cross-file edits to the registered workspace-edit applier (H3),
 * falling back to single-model Monaco edits when no bulk applier is installed.
 */
export function buildMonacoWorkspaceEditOrCustom(
  deps: LspAdapterRuntimeDeps,
  model: Monaco.editor.ITextModel,
  context: LspModelContext,
  rawEdit: LspWorkspaceEdit,
  label?: string
): Monaco.languages.WorkspaceEdit {
  const edit = stripShadowUrisFromWorkspaceEdit(rawEdit)
  if (!edit) {
    return { edits: [] }
  }
  const applier = deps.getWorkspaceEditApplier()
  if (applier) {
    installMonacoCustomBulkEditInterceptor(deps.monaco)
    const confirmAnnotation = findFirstConfirmationAnnotation(edit)
    const effectiveLabel = confirmAnnotation?.label ?? label
    const runApply = async () => {
      const isApplied = await applier({ context, model, edit, label: effectiveLabel })
      return {
        isApplied,
        ariaSummary: isApplied ? (effectiveLabel ?? 'Applied workspace edit') : ''
      }
    }
    const customEdit: OrcaCustomWorkspaceEdit = {
      resource: model.uri,
      ...(effectiveLabel
        ? {
            metadata: {
              label: effectiveLabel,
              ...(confirmAnnotation?.description
                ? { description: confirmAnnotation.description }
                : {}),
              needsConfirmation: Boolean(confirmAnnotation)
            }
          }
        : {}),
      orcaApply: runApply,
      redo: async () => {
        await runApply()
      },
      undo: () => {}
    }
    return { edits: [customEdit] }
  }
  return convertLspWorkspaceEditToMonaco(deps, context, edit, {
    singleModelOnly: true
  })
}
