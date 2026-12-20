import type { editor } from 'monaco-editor'
import type {
  LspNotifySaveOptions,
  LspSaveSnapshot
} from '@/lib/editor/lsp/document-sync/lsp-document-sync-arbiter'
import type {
  EditorCommittedSaveReceipt,
  EditorSaveCallOptions,
  EditorSaveFileOutcome
} from '../save/queue/editor-save-receipt'

export type LspAwareSaveOutcome = boolean | EditorSaveFileOutcome | void

function resolveCommittedSave(
  outcome: LspAwareSaveOutcome,
  capturedReceipt: EditorCommittedSaveReceipt | null
): { committed: boolean; receipt: EditorCommittedSaveReceipt | null } {
  if (outcome === false) {
    return { committed: false, receipt: null }
  }
  if (outcome && typeof outcome === 'object' && 'committed' in outcome) {
    return outcome.committed
      ? { committed: true, receipt: outcome.receipt ?? capturedReceipt }
      : { committed: false, receipt: null }
  }
  return { committed: true, receipt: capturedReceipt }
}

export function runLspAwareEditorSave(params: {
  diskContent: string
  getModel: () => editor.ITextModel | null | undefined
  captureSaveSnapshot: () => LspSaveSnapshot | null
  notifySave?: (text?: string, options?: LspNotifySaveOptions) => void
  onSave: (
    diskContent: string,
    options?: EditorSaveCallOptions
  ) => Promise<LspAwareSaveOutcome> | LspAwareSaveOutcome
}): Promise<boolean> | boolean | void {
  const { diskContent, captureSaveSnapshot, notifySave, onSave } = params
  const lspSnapshot = captureSaveSnapshot()
  // Bind post-save notification to the initiating attachment instance rather than a mutable ref.
  const boundNotifySave = lspSnapshot?.notifySave ?? notifySave
  let capturedReceipt: EditorCommittedSaveReceipt | null = null
  const saveOptions: EditorSaveCallOptions = {
    capturePreWriteLspSnapshot: () => lspSnapshot?.captureCurrent?.() ?? null,
    onCommitted: (receipt) => {
      capturedReceipt = receipt
    }
  }
  const notifyAfterSave = (
    isAsyncSnapshot: boolean,
    receipt: EditorCommittedSaveReceipt | null
  ): void => {
    if (!lspSnapshot || !boundNotifySave) {
      return
    }
    if (receipt && lspSnapshot.filePath && receipt.filePath !== lspSnapshot.filePath) {
      return
    }
    const text = receipt?.modelText ?? lspSnapshot.text
    const savedVersion = receipt?.syncedVersion ?? lspSnapshot.version
    boundNotifySave(text, { isAsyncSnapshot, savedVersion })
  }
  const outcome = onSave(diskContent, saveOptions)
  if (outcome && typeof outcome === 'object' && 'then' in outcome) {
    return outcome.then(
      (result) => {
        const resolved = resolveCommittedSave(result, capturedReceipt)
        if (resolved.committed) {
          notifyAfterSave(true, resolved.receipt)
        }
        return resolved.committed
      },
      () => false
    )
  }
  const resolved = resolveCommittedSave(outcome, capturedReceipt)
  if (resolved.committed) {
    notifyAfterSave(false, resolved.receipt)
  }
  return typeof outcome === 'boolean' || outcome === undefined ? outcome : resolved.committed
}
