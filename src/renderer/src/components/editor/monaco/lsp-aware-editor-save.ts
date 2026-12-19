import type { editor } from 'monaco-editor'
import type {
  LspNotifySaveOptions,
  LspSaveSnapshot
} from '@/lib/editor/lsp/document-sync/lsp-document-sync-arbiter'

export function runLspAwareEditorSave(params: {
  diskContent: string
  getModel: () => editor.ITextModel | null | undefined
  captureSaveSnapshot: () => LspSaveSnapshot | null
  notifySave: (text?: string, options?: LspNotifySaveOptions) => void
  onSave: (diskContent: string) => Promise<boolean> | boolean | void
}): Promise<boolean> | boolean | void {
  const { diskContent, getModel, captureSaveSnapshot, notifySave, onSave } = params
  const lspSnapshot = captureSaveSnapshot()
  const modelAtStart = getModel()
  const fallbackModelText =
    modelAtStart && !modelAtStart.isDisposed() ? modelAtStart.getValue() : undefined
  const notifyAfterSave = (isAsyncSnapshot: boolean): void => {
    if (lspSnapshot) {
      notifySave(lspSnapshot.text, { isAsyncSnapshot, savedVersion: lspSnapshot.version })
      return
    }
    if (fallbackModelText !== undefined) {
      notifySave(fallbackModelText, { isAsyncSnapshot })
    }
  }
  const outcome = onSave(diskContent)
  if (outcome && typeof outcome === 'object' && 'then' in outcome) {
    return outcome.then(
      (saved) => {
        if (saved !== false) {
          notifyAfterSave(true)
        }
        return saved !== false
      },
      () => false
    )
  }
  if (outcome !== false) {
    notifyAfterSave(false)
  }
  return outcome
}
