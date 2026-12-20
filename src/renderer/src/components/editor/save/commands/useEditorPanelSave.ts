import { useCallback, useContext } from 'react'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { ConfirmationDialogContext } from '@/components/dismiss/confirmation/confirmation-dialog-context'
import { attemptEditorFileSave, confirmEditorUtf8Conversion } from './editor-file-save-attempt'
import type { EditorSaveCallOptions } from '../queue/editor-save-receipt'
import { getEditorSaveTargetFile } from '../queue/editor-save-target'

type UseEditorPanelSaveParams = {
  activeFile: OpenFile | null
  openFiles: OpenFile[]
  requestRenameForFile: (fileId: string) => void
}

export function useEditorPanelSave({
  activeFile,
  openFiles,
  requestRenameForFile
}: UseEditorPanelSaveParams) {
  // Why the bare context: panels rendered outside the provider (tests, isolated surfaces) just refuse.
  const confirm = useContext(ConfirmationDialogContext)
  const handleSaveForFile = useCallback(
    async (
      file: OpenFile | null,
      content: string,
      options?: EditorSaveCallOptions
    ): Promise<boolean> => {
      if (!file) {
        return false
      }
      const saveTargetFile = getEditorSaveTargetFile(file, openFiles)
      if (!saveTargetFile) {
        return false
      }
      if (saveTargetFile.isUntitled) {
        requestRenameForFile(saveTargetFile.id)
        return false
      }
      return attemptEditorFileSave(
        {
          fileId: saveTargetFile.id,
          fallbackContent: content,
          capturePreWriteLspSnapshot: options?.capturePreWriteLspSnapshot,
          onCommitted: options?.onCommitted
        },
        confirm ? () => confirmEditorUtf8Conversion(confirm, saveTargetFile.filePath) : undefined
      )
    },
    [confirm, openFiles, requestRenameForFile]
  )
  const handleSave = useCallback(
    (content: string, options?: EditorSaveCallOptions): Promise<boolean> =>
      handleSaveForFile(activeFile, content, options),
    [activeFile, handleSaveForFile]
  )
  return { handleSave, handleSaveForFile }
}
