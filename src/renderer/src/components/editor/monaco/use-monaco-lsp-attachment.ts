import { useEffect, useRef } from 'react'
import type { editor } from 'monaco-editor'
import { resolveLspWorkspaceFileScope } from '@/lib/editor/lsp/document-sync/lsp-workspace-file-scope'
import {
  getLspDocumentSyncArbiter,
  type LspArbitratedDocumentAttachment
} from '@/lib/editor/lsp/document-sync/lsp-document-sync-arbiter'

export function useMonacoLspAttachment(params: {
  mountedEditor: editor.IStandaloneCodeEditor | null
  fileId: string
  filePath: string
  coreLanguage: string
  worktreeId?: string
  passiveMirror: boolean
  liveTail: boolean
}): { notifySave: (text: string) => void } {
  const { mountedEditor, fileId, filePath, coreLanguage, worktreeId, passiveMirror, liveTail } =
    params
  const attachmentRef = useRef<LspArbitratedDocumentAttachment | null>(null)

  useEffect(() => {
    if (!mountedEditor || passiveMirror || liveTail) {
      return
    }
    const model = mountedEditor.getModel()
    if (!model || model.isDisposed()) {
      return
    }
    const context = resolveLspWorkspaceFileScope({
      fileId,
      filePath,
      languageId: coreLanguage,
      worktreeId,
      requireEditMode: true
    })
    if (!context) {
      return
    }
    const attachment = getLspDocumentSyncArbiter().attachModeAModel({ model, context })
    attachmentRef.current = attachment
    return () => {
      if (attachmentRef.current === attachment) {
        attachmentRef.current = null
      }
      attachment.dispose()
    }
  }, [mountedEditor, fileId, filePath, coreLanguage, worktreeId, passiveMirror, liveTail])

  return {
    notifySave: (text: string) => {
      attachmentRef.current?.notifySave(text)
    }
  }
}
