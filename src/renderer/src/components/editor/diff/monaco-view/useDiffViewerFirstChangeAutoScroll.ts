import { useEffect, useRef } from 'react'
import type { RefObject } from 'react'
import type { editor } from 'monaco-editor'
import { diffViewStateCache } from '@/components/editor/model-lifetime/retention/editor-view-state-cache'
import {
  hasDiffViewStateHandoffGuard,
  subscribeDiffViewStateHandoffGuard
} from '../../view-state-handoff/diff-view-state-handoff'

type DiffViewerFirstChangeAutoScrollInput = {
  diffEditorRef: RefObject<editor.IStandaloneDiffEditor | null>
  modifiedEditor: editor.ICodeEditor | null
  modelKey: string
  modelOwnerKey?: string
  viewStateId?: string
  pendingScrollCommentId: string | null
}

/** Center once per model after comment view zones settle, avoiding later geometry shifts. */
export function useDiffViewerFirstChangeAutoScroll({
  diffEditorRef,
  modifiedEditor,
  modelKey,
  modelOwnerKey,
  viewStateId,
  pendingScrollCommentId
}: DiffViewerFirstChangeAutoScrollInput): void {
  const didAutoScrollFirstDiffRef = useRef(false)
  const didAutoScrollModelKeyRef = useRef(modelKey)
  useEffect(() => {
    if (didAutoScrollModelKeyRef.current !== modelKey) {
      didAutoScrollModelKeyRef.current = modelKey
      didAutoScrollFirstDiffRef.current = false
    }
    const diffEditor = diffEditorRef.current
    if (!diffEditor || !modifiedEditor) {
      return
    }
    if (didAutoScrollFirstDiffRef.current) {
      return
    }
    if (diffViewStateCache.get(modelKey)) {
      return
    }
    if (hasDiffViewStateHandoffGuard(modelOwnerKey, viewStateId)) {
      return
    }
    if (pendingScrollCommentId) {
      // Consume the one-shot when comment navigation owns scrolling so clearing its request cannot trigger a competing scroll.
      didAutoScrollFirstDiffRef.current = true
      return
    }
    let rafId: number | null = null
    const run = (): void => {
      if (
        didAutoScrollFirstDiffRef.current ||
        diffViewStateCache.get(modelKey) ||
        hasDiffViewStateHandoffGuard(modelOwnerKey, viewStateId)
      ) {
        return
      }
      const changes = diffEditor.getLineChanges()
      if (!changes || changes.length === 0) {
        return
      }
      const line = Math.max(1, changes[0].modifiedStartLineNumber)
      // Defer one frame so view zones are laid out before measuring; cancel any earlier rAF to avoid a redundant scroll.
      if (rafId !== null) {
        cancelAnimationFrame(rafId)
      }
      rafId = requestAnimationFrame(() => {
        rafId = null
        if (
          didAutoScrollFirstDiffRef.current ||
          diffViewStateCache.get(modelKey) ||
          hasDiffViewStateHandoffGuard(modelOwnerKey, viewStateId) ||
          !modifiedEditor.getModel()
        ) {
          return
        }
        const top = modifiedEditor.getTopForLineNumber(line, true)
        const editorHeight = modifiedEditor.getLayoutInfo().height
        modifiedEditor.setPosition({ lineNumber: line, column: 1 })
        modifiedEditor.setScrollTop(Math.max(0, top - editorHeight / 2))
        didAutoScrollFirstDiffRef.current = true
      })
    }
    if (diffEditor.getLineChanges()) {
      run()
    }
    const sub = diffEditor.onDidUpdateDiff(() => run())
    const unsubHandoff = subscribeDiffViewStateHandoffGuard(modelOwnerKey, viewStateId, () => {
      if (hasDiffViewStateHandoffGuard(modelOwnerKey, viewStateId) && rafId !== null) {
        cancelAnimationFrame(rafId)
        rafId = null
      } else {
        run()
      }
    })
    return () => {
      unsubHandoff()
      sub.dispose()
      if (rafId !== null) {
        cancelAnimationFrame(rafId)
      }
    }
  }, [diffEditorRef, modifiedEditor, modelKey, modelOwnerKey, viewStateId, pendingScrollCommentId])
}
