import { useEffect, type RefObject } from 'react'
import type { IDisposable, editor } from 'monaco-editor'
import { appStoreActions } from '@/store/actions'
import { useAppStore } from '@/store/index'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { useMonacoRevealScheduler } from '../../monaco/use-monaco-reveal-scheduler'
import { discardDiffViewStateHandoff } from '../../view-state-handoff/diff-view-state-handoff'

export function useDiffViewerPendingReveal(params: {
  readonly modifiedEditor: editor.IStandaloneCodeEditor | null
  readonly limited: boolean
  readonly filePath: string
  readonly modelKey: string
  readonly modelOwnerKey: string | undefined
  readonly viewStateId: string | undefined
  readonly viewStateRestoreRef: RefObject<IDisposable | null>
}): void {
  const {
    modifiedEditor,
    limited,
    filePath,
    modelKey,
    modelOwnerKey,
    viewStateId,
    viewStateRestoreRef
  } = params
  const pendingEditorReveal = useAppStoreKey('pendingEditorReveal')
  const { cancelScheduledReveal, clearTransientRevealHighlight, queueReveal } =
    useMonacoRevealScheduler()

  useEffect(() => {
    return () => {
      cancelScheduledReveal()
      clearTransientRevealHighlight()
    }
  }, [cancelScheduledReveal, clearTransientRevealHighlight])

  useEffect(() => {
    if (!modifiedEditor || limited || !pendingEditorReveal) {
      return
    }
    const ownerId = modelOwnerKey ?? modelKey
    const targetViewId = viewStateId ?? modelKey
    const matchesFile = pendingEditorReveal.fileId
      ? pendingEditorReveal.fileId === ownerId
      : pendingEditorReveal.filePath === filePath
    const matchesView =
      !pendingEditorReveal.viewStateId || pendingEditorReveal.viewStateId === targetViewId
    if (!matchesFile || !matchesView) {
      return
    }
    const reveal = pendingEditorReveal
    // Explicit line navigation takes priority over C5 diff view-state restore.
    discardDiffViewStateHandoff(modelOwnerKey, viewStateId)
    viewStateRestoreRef.current?.dispose()
    queueReveal(
      modifiedEditor,
      reveal.line,
      reveal.column,
      reveal.matchLength,
      () => {
        reveal.onApplied?.()
        if (useAppStore.getState().pendingEditorReveal === reveal) {
          appStoreActions.setPendingEditorReveal(null)
        }
      },
      () => useAppStore.getState().pendingEditorReveal === reveal && reveal.canApply?.() !== false
    )
  }, [
    modifiedEditor,
    limited,
    pendingEditorReveal,
    filePath,
    modelKey,
    modelOwnerKey,
    viewStateId,
    viewStateRestoreRef,
    queueReveal
  ])
}
