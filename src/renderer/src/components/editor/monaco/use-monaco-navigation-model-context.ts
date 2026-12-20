import { useEffect } from 'react'
import type { editor } from 'monaco-editor'
import { registerNavigationModelContext } from '@/lib/editor/navigation/monaco-code-navigation'

/** Keeps Monaco go-to-definition / navigation context bound to the mounted editor's active model. */
export function useMonacoNavigationModelContext(params: {
  mountedEditor: editor.IStandaloneCodeEditor | null
  modelUri: string
  fileId?: string
  worktreeId: string | undefined
  filePath: string
  relativePath: string
  externalSource?: 'lsp-definition'
}): void {
  const { mountedEditor, modelUri, fileId, worktreeId, filePath, relativePath, externalSource } =
    params
  useEffect(() => {
    if (!mountedEditor || !worktreeId) {
      return
    }
    const registerCurrent = (): (() => void) => {
      const model = mountedEditor.getModel()
      return model
        ? registerNavigationModelContext(model.uri.toString(), {
            ...(fileId ? { fileId } : {}),
            worktreeId,
            filePath,
            relativePath,
            ...(externalSource ? { externalSource } : {})
          })
        : () => {}
    }
    let unregister = registerCurrent()
    const modelSub = mountedEditor.onDidChangeModel(() => {
      unregister()
      unregister = registerCurrent()
    })
    return () => {
      modelSub.dispose()
      unregister()
    }
  }, [mountedEditor, modelUri, fileId, worktreeId, filePath, relativePath, externalSource])
}
