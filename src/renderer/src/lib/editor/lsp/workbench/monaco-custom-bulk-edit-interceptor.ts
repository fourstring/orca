import type * as Monaco from 'monaco-editor'

export type BulkEditApplyResult = {
  ariaSummary: string
  isApplied: boolean
}

export type OrcaCustomWorkspaceEdit = Monaco.languages.ICustomEdit & {
  orcaApply?: () => Promise<BulkEditApplyResult>
}

type BulkEditServiceShape = {
  apply(
    editsIn: Monaco.languages.WorkspaceEdit | unknown[],
    options?: unknown
  ): Promise<BulkEditApplyResult>
  __orcaCustomBulkEditPatched?: true
}

type EditorWithContributions = {
  getContribution?: (id: string) => unknown
}

type MonacoEditorNamespaceLike = {
  getEditors?: () => readonly EditorWithContributions[]
  onDidCreateEditor?: (listener: (editor: EditorWithContributions) => void) => Monaco.IDisposable
}

const hookedEditorNamespaces = new WeakSet<object>()

function isCustomWorkspaceEditEntry(entry: unknown): entry is OrcaCustomWorkspaceEdit {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'redo' in entry &&
    typeof entry.redo === 'function'
  )
}

function isBulkEditServiceShape(value: unknown): value is BulkEditServiceShape {
  return (
    typeof value === 'object' &&
    value !== null &&
    'apply' in value &&
    typeof value.apply === 'function'
  )
}

export function patchStandaloneBulkEditServiceInstance(
  service: BulkEditServiceShape | null | undefined
): void {
  if (!service || typeof service.apply !== 'function' || service.__orcaCustomBulkEditPatched) {
    return
  }
  const originalApply = service.apply.bind(service)
  service.apply = async (editsIn, options) => {
    if (
      !Array.isArray(editsIn) &&
      typeof editsIn === 'object' &&
      editsIn !== null &&
      Array.isArray(editsIn.edits) &&
      editsIn.edits.some(isCustomWorkspaceEditEntry)
    ) {
      const customEdits: OrcaCustomWorkspaceEdit[] = []
      const standardEdits: (
        | Monaco.languages.IWorkspaceTextEdit
        | Monaco.languages.IWorkspaceFileEdit
      )[] = []

      for (const candidate of editsIn.edits) {
        if (isCustomWorkspaceEditEntry(candidate)) {
          customEdits.push(candidate)
        } else {
          standardEdits.push(candidate)
        }
      }

      let anyApplied = false
      const summaries: string[] = []
      if (standardEdits.length > 0) {
        const res = await originalApply({ edits: standardEdits }, options)
        if (res.isApplied) {
          anyApplied = true
          if (res.ariaSummary) {
            summaries.push(res.ariaSummary)
          }
        }
      }
      for (const custom of customEdits) {
        if (typeof custom.orcaApply === 'function') {
          const outcome = await custom.orcaApply()
          if (outcome.isApplied) {
            anyApplied = true
            if (outcome.ariaSummary) {
              summaries.push(outcome.ariaSummary)
            }
          }
        } else {
          await custom.redo()
          anyApplied = true
        }
      }
      return { ariaSummary: anyApplied ? summaries.join('; ') : '', isApplied: anyApplied }
    }
    return originalApply(editsIn, options)
  }
  service.__orcaCustomBulkEditPatched = true
}

function patchBulkEditServiceFromEditor(editor: EditorWithContributions): void {
  const renameCtrl = editor.getContribution?.('editor.contrib.renameController')
  if (
    typeof renameCtrl === 'object' &&
    renameCtrl !== null &&
    '_bulkEditService' in renameCtrl &&
    isBulkEditServiceShape(renameCtrl._bulkEditService)
  ) {
    patchStandaloneBulkEditServiceInstance(renameCtrl._bulkEditService)
  }
}

/**
 * Standalone `monaco-editor`'s `StandaloneBulkEditService` rejects `ICustomEdit` entries by default.
 * Hook `editor.onDidCreateEditor` on the active Monaco API object so the exact singleton
 * `IBulkEditService` shared by `RenameController` and `CodeAction` executes `ICustomEdit` and propagates `isApplied`.
 */
export function installMonacoCustomBulkEditInterceptor(
  monacoApi: { editor?: MonacoEditorNamespaceLike } | null | undefined
): void {
  const editorNs = monacoApi?.editor
  if (!editorNs || typeof editorNs !== 'object') {
    return
  }
  for (const existingEditor of editorNs.getEditors?.() ?? []) {
    patchBulkEditServiceFromEditor(existingEditor)
  }
  if (hookedEditorNamespaces.has(editorNs)) {
    return
  }
  hookedEditorNamespaces.add(editorNs)
  editorNs.onDidCreateEditor?.((createdEditor) => {
    // `onDidCreateEditor` fires during `CodeEditorWidget` super() before `_contributions.initialize()`.
    queueMicrotask(() => patchBulkEditServiceFromEditor(createdEditor))
  })
}
