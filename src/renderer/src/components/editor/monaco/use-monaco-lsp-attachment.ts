import { useCallback, useEffect, useRef } from 'react'
import type { editor } from 'monaco-editor'
import { resolveLspWorkspaceFileScope } from '@/lib/editor/lsp/document-sync/lsp-workspace-file-scope'
import {
  getLspDocumentSyncArbiter,
  type LspArbitratedDocumentAttachment,
  type LspNotifySaveOptions,
  type LspSaveSnapshot
} from '@/lib/editor/lsp/document-sync/lsp-document-sync-arbiter'
import {
  installClangdSwitchSourceHeaderAction,
  isClangdHeaderSwitchLanguage
} from '@/lib/editor/lsp/workbench/clangd-switch-source-header'
import { monaco } from '@/lib/editor/monaco/monaco-setup'

export function useMonacoLspAttachment(params: {
  mountedEditor: editor.IStandaloneCodeEditor | null
  fileId: string
  filePath: string
  coreLanguage: string
  worktreeId?: string
  passiveMirror: boolean
  liveTail: boolean
}): {
  captureSaveSnapshot: () => LspSaveSnapshot | null
  notifySave: (text?: string, options?: LspNotifySaveOptions) => void
} {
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
    const switchHeaderAction = isClangdHeaderSwitchLanguage(context.languageId)
      ? installClangdSwitchSourceHeaderAction(mountedEditor, monaco)
      : null
    attachmentRef.current = attachment
    return () => {
      if (attachmentRef.current === attachment) {
        attachmentRef.current = null
      }
      switchHeaderAction?.dispose()
      attachment.dispose()
    }
  }, [mountedEditor, fileId, filePath, coreLanguage, worktreeId, passiveMirror, liveTail])

  const captureSaveSnapshot = useCallback(
    (): LspSaveSnapshot | null => attachmentRef.current?.captureSaveSnapshot() ?? null,
    []
  )
  const notifySave = useCallback((text?: string, options?: LspNotifySaveOptions) => {
    attachmentRef.current?.notifySave(text, options)
  }, [])

  return { captureSaveSnapshot, notifySave }
}
