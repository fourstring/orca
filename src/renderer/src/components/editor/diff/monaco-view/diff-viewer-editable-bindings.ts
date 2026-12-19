import type { MutableRefObject } from 'react'
import type { editor } from 'monaco-editor'
import {
  installEditorSaveShortcut,
  installMonacoEditorFindShortcut
} from '../../commands/editor-shortcuts'
import { onDiffModelEdit } from './diff-model-line-ending'

type EditableDiffPanePropsRef = MutableRefObject<{
  fileText: (modelText: string) => string
  onSave?: (content: string) => void
  onContentChange?: (content: string) => void
}>

export function attachEditableDiffPaneBindings(
  originalEditor: editor.IStandaloneCodeEditor,
  modifiedEditor: editor.IStandaloneCodeEditor,
  propsRef: EditableDiffPanePropsRef
): void {
  const readText = () => propsRef.current.fileText(modifiedEditor.getValue())
  const cleanupSaveShortcut = installEditorSaveShortcut(modifiedEditor.getContainerDomNode(), () =>
    propsRef.current.onSave?.(readText())
  )
  const cleanupOriginalFindShortcut = installMonacoEditorFindShortcut(originalEditor)
  const cleanupModifiedFindShortcut = installMonacoEditorFindShortcut(modifiedEditor)
  const modelContentSub = onDiffModelEdit(modifiedEditor, () =>
    propsRef.current.onContentChange?.(readText())
  )
  modifiedEditor.onDidDispose(() => {
    // Shortcut bridges and model subscriptions belong to this diff instance.
    cleanupSaveShortcut()
    cleanupOriginalFindShortcut()
    cleanupModifiedFindShortcut()
    modelContentSub.dispose()
  })
}
