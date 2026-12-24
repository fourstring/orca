import { useCallback, useRef } from 'react'
import { useAppStore } from '@/store/index'
import { resolveTabDisplayForFile } from '../../view-state-handoff/tab-view-state-content-key'
import { discardTabViewStateHandoff } from '../../view-state-handoff/tab-view-state-handoff-store'
import type { CombinedDiffViewRestore } from '../remember-view/use-combined-diff-view-restore'

export type CombinedDiffDirectScrollInput = {
  hasDirectScrollInput: () => boolean
  markDirectScrollInput: () => void
}

export function useCombinedDiffDirectScrollInput({
  file,
  viewStateScopeId
}: CombinedDiffViewRestore['handoffTarget']): CombinedDiffDirectScrollInput {
  const directScrollInputUntilRef = useRef(0)

  const markDirectScrollInput = useCallback((): void => {
    const now = window.performance.now()
    if (now >= directScrollInputUntilRef.current) {
      const tabId = viewStateScopeId ?? file.id
      discardTabViewStateHandoff(
        resolveTabDisplayForFile(useAppStore.getState(), file, tabId),
        tabId
      )
    }
    directScrollInputUntilRef.current = now + 250
  }, [file, viewStateScopeId])

  const hasDirectScrollInput = useCallback(
    () => window.performance.now() < directScrollInputUntilRef.current,
    []
  )

  return { hasDirectScrollInput, markDirectScrollInput }
}
