import { useCallback, useEffect, useRef } from 'react'
import type { editor } from 'monaco-editor'
import {
  useLspEditorModel,
  useLspWorkspaceFileScope
} from '@/lib/editor/lsp/document-sync/use-lsp-workspace-file-scope'
import {
  getLspDocumentSyncArbiter,
  type LspArbitratedDocumentAttachment,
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
} {
  const { mountedEditor, fileId, filePath, coreLanguage, worktreeId, passiveMirror, liveTail } =
    params
  const attachmentRef = useRef<LspArbitratedDocumentAttachment | null>(null)
  const instance = passiveMirror || liveTail ? null : mountedEditor
  const model = useLspEditorModel(instance)
  const context = useLspWorkspaceFileScope(!!model, {
    fileId,
    filePath,
    languageId: coreLanguage,
    worktreeId,
    requireEditMode: true
  })

  useEffect(() => {
    if (!instance || !context) {
      return
    }
    if (!model || model !== instance.getModel() || model.isDisposed()) {
      return
    }
    const attachment = getLspDocumentSyncArbiter().attachModeAModel({ model, context })
    const switchHeaderAction = isClangdHeaderSwitchLanguage(context.languageId)
      ? installClangdSwitchSourceHeaderAction(instance, monaco)
      : null
    attachmentRef.current = attachment
    return () => {
      if (attachmentRef.current === attachment) {
        attachmentRef.current = null
      }
      switchHeaderAction?.dispose()
      attachment.dispose()
    }
  }, [instance, model, context])

  const captureSaveSnapshot = useCallback(
    (): LspSaveSnapshot | null => attachmentRef.current?.captureSaveSnapshot() ?? null,
    []
  )

  return { captureSaveSnapshot }
}
