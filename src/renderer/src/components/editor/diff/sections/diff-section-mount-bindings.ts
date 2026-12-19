import type { Dispatch, SetStateAction } from 'react'
import type { editor as monacoEditor } from 'monaco-editor'
import { hasLayoutBox } from '@/lib/list-interaction/virtualized-hidden-row-measurement'
import {
  installEditorSaveShortcut,
  installMonacoEditorFindShortcut
} from '../../commands/editor-shortcuts'
import { isEditorContentAtBaseline } from '../../model-lifetime/buffer-text/editor-content-dirty-state'
import { diffFileText } from '../monaco-view/diff-model-file-text'
import { onDiffModelEdit } from '../monaco-view/diff-model-line-ending'
import { afterDiffModelEdit } from './diff-section-bom-history'
import { getLiveDiffSectionRenderLimit } from './diff-section-live-render-limit'
import { diffSectionHasBom, diffSectionSavedContent, type DiffSection } from './diff-section-types'

export function attachDiffSectionHeightObserver(
  editor: monacoEditor.IStandaloneDiffEditor,
  modified: monacoEditor.IStandaloneCodeEditor,
  index: number,
  setSectionHeights: Dispatch<SetStateAction<Record<number, number>>>
): () => void {
  // Wait for Monaco’s hidden-region layout; earlier full-file measurements make virtualized rows jump on remount.
  let diffLayoutReady = false
  let pendingHeightFrame: number | null = null
  const updateHeight = (): void => {
    // Zero-width side-by-side editors fall back to inline and report an incorrect taller height.
    if (!hasLayoutBox(editor.getContainerDomNode())) {
      return
    }
    const contentHeight = editor.getModifiedEditor().getContentHeight()
    setSectionHeights((prev) => {
      if (prev[index] === contentHeight) {
        return prev
      }
      return { ...prev, [index]: contentHeight }
    })
  }
  const requestHeightUpdate = (): void => {
    if (pendingHeightFrame !== null) {
      return
    }
    pendingHeightFrame = window.requestAnimationFrame(() => {
      pendingHeightFrame = null
      updateHeight()
    })
  }
  const markDiffLayoutReady = (): void => {
    diffLayoutReady = true
    requestHeightUpdate()
  }
  const contentSizeSub = modified.onDidContentSizeChange(() => {
    if (diffLayoutReady) {
      requestHeightUpdate()
    }
  })
  const diffUpdateSub = editor.onDidUpdateDiff(markDiffLayoutReady)
  if (editor.getLineChanges() !== null) {
    markDiffLayoutReady()
  }
  return () => {
    contentSizeSub.dispose()
    diffUpdateSub.dispose()
    if (pendingHeightFrame !== null) {
      window.cancelAnimationFrame(pendingHeightFrame)
      pendingHeightFrame = null
    }
  }
}

export function attachDiffSectionEditableBindings(
  editor: monacoEditor.IStandaloneDiffEditor,
  modified: monacoEditor.IStandaloneCodeEditor,
  index: number,
  setSections: Dispatch<SetStateAction<DiffSection[]>>,
  onSave: () => Promise<void>
): void {
  const original = editor.getOriginalEditor()
  const cleanupSaveShortcut = installEditorSaveShortcut(modified.getContainerDomNode(), onSave)
  const cleanupOriginalFindShortcut = installMonacoEditorFindShortcut(original)
  const cleanupModifiedFindShortcut = installMonacoEditorFindShortcut(modified)
  const modelContentSub = onDiffModelEdit(modified, (event) => {
    const text = modified.getValue()
    const model = modified.getModel()
    if (!model) {
      return
    }
    const version = model.getAlternativeVersionId()
    setSections((prev) => {
      let changed = false
      const next = prev.map((s, i) => {
        if (i !== index) {
          return s
        }
        const bom = afterDiffModelEdit(
          s.bom ?? { present: diffSectionHasBom(s) },
          model.id,
          version,
          text,
          event
        )
        const current = diffFileText(diffSectionSavedContent(s), text, bom.present)
        // Monaco holds a file with one line ending throughout, so an undone edit in a file that
        // mixes them never matches the loaded text exactly. Compare the way editor tabs do.
        const dirty = !isEditorContentAtBaseline(
          current,
          s.diffResult?.kind === 'text'
            ? s.diffResult
            : { content: s.modifiedContent, isBinary: false },
          false
        )
        if (s.modifiedContent === current && s.dirty === dirty && s.bom === bom) {
          return s
        }
        changed = true
        // Virtualized rows unmount offscreen; retain drafts in section state beyond Monaco’s lifetime.
        return {
          ...s,
          modifiedContent: current,
          bom,
          dirty,
          largeDiffRenderLimit: getLiveDiffSectionRenderLimit({
            section: s,
            modifiedEditor: modified,
            modifiedContent: current
          })
        }
      })
      return changed ? next : prev
    })
  })
  modified.onDidDispose(() => {
    // Dispose shortcut bridges and model subscriptions with their owning diff instance.
    cleanupSaveShortcut()
    cleanupOriginalFindShortcut()
    cleanupModifiedFindShortcut()
    modelContentSub.dispose()
  })
}
