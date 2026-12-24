import { detectLanguage } from '../../../../../../shared/editor-language/editor-language-detect'
import { lineRevealNeedsSourceView } from '@/components/editor/view-mode/markdown-preview-controls'
import { resolveTabDisplayForFile } from '@/components/editor/view-state-handoff/tab-view-state-content-key'
import {
  applyTargetTabMarkdownViewMode,
  resolveTargetTabForFileAction
} from '@/components/editor/view-state-handoff/tab-view-mode-actions'
import { discardTabViewStateHandoff } from '@/components/editor/view-state-handoff/tab-view-state-handoff-store'
import type { FileSearchResultOwner } from '@/lib/files/search/file-search-result-owner'
import { useAppStore } from '@/store/index'
import type {
  SearchFileResult,
  SearchMatch
} from '../../../../../../shared/file-search/code-search-types'

const pendingReveals = new WeakMap<React.RefObject<number | null>, object>()

export function cancelRevealFrame(frameRef: React.RefObject<number | null>): void {
  pendingReveals.delete(frameRef)
  if (frameRef.current !== null) {
    cancelAnimationFrame(frameRef.current)
    frameRef.current = null
  }
}

export function openMatchResult(params: {
  resultOwner: FileSearchResultOwner | null
  fileResult: SearchFileResult
  match: SearchMatch
  openFile: (
    file: {
      filePath: string
      relativePath: string
      worktreeId: string
      language: string
      mode: 'edit'
      runtimeEnvironmentId: string | null
    },
    options: { suppressActiveRuntimeFallback: boolean; requireSelectionForResult: boolean }
  ) => string | Promise<string | undefined>
  setMarkdownViewMode: (fileId: string, mode: 'source') => void
  setPendingEditorReveal: (
    reveal: {
      filePath: string
      fileId?: string
      viewStateId?: string
      line: number
      column: number
      matchLength: number
      lfPosition: true
    } | null
  ) => void
  revealRafRef: React.RefObject<number | null>
  revealInnerRafRef: React.RefObject<number | null>
}): void {
  const {
    resultOwner,
    fileResult,
    match,
    openFile,
    setMarkdownViewMode,
    setPendingEditorReveal,
    revealRafRef,
    revealInnerRafRef
  } = params

  if (!resultOwner) {
    return
  }

  const language = detectLanguage(fileResult.relativePath)
  const opened = openFile(
    {
      filePath: fileResult.filePath,
      relativePath: fileResult.relativePath,
      worktreeId: resultOwner.worktreeId,
      runtimeEnvironmentId: resultOwner.runtimeEnvironmentId,
      language,
      mode: 'edit'
    },
    {
      suppressActiveRuntimeFallback: resultOwner.runtimeEnvironmentId === null,
      requireSelectionForResult: true
    }
  )
  cancelRevealFrame(revealRafRef)
  cancelRevealFrame(revealInnerRafRef)
  setPendingEditorReveal(null)

  const reveal = (fileId: string) => {
    let targetViewStateId: string | undefined
    if (lineRevealNeedsSourceView(fileResult.filePath, language)) {
      const state = useAppStore.getState()
      const file = state.openFiles.find((candidate) => candidate.id === fileId)
      if (file) {
        const targetTab = resolveTargetTabForFileAction(state, file)
        targetViewStateId = targetTab?.id
        applyTargetTabMarkdownViewMode(state, file, targetTab, 'source', setMarkdownViewMode)
        if (targetTab) {
          discardTabViewStateHandoff(
            resolveTabDisplayForFile(state, file, targetTab.id, targetTab),
            targetTab.id
          )
        }
      } else {
        setMarkdownViewMode(fileId, 'source')
      }
    }
    // Wait two frames for tab and Monaco focus and layout, matching terminal-link navigation.
    revealRafRef.current = requestAnimationFrame(() => {
      revealInnerRafRef.current = requestAnimationFrame(() => {
        setPendingEditorReveal({
          filePath: fileResult.filePath,
          fileId,
          ...(targetViewStateId ? { viewStateId: targetViewStateId } : {}),
          line: match.line,
          column: match.column,
          matchLength: match.matchLength,
          lfPosition: true
        })
        cancelRevealFrame(revealRafRef)
        cancelRevealFrame(revealInnerRafRef)
      })
    })
  }
  if (typeof opened === 'string') {
    reveal(opened)
  } else {
    const request = {}
    pendingReveals.set(revealRafRef, request)
    void opened.then((fileId) => {
      if (pendingReveals.get(revealRafRef) === request) {
        pendingReveals.delete(revealRafRef)
        if (fileId) {
          reveal(fileId)
        }
      }
    })
  }
}
