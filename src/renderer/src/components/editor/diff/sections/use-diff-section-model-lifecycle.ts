import { useCallback, useEffect } from 'react'
import { monaco } from '@/lib/editor/monaco/monaco-setup'
import {
  disposeUnattachedMonacoModelPaths,
  type DiffViewerModelPaths
} from '../monaco-view/diff-monaco-model-disposal'

// Dispose a path's models on unmount, collapse or content refresh so remounts cannot leak detached models.
export function useDiffSectionModelLifecycle(params: {
  modelPaths: DiffViewerModelPaths
  collapsed: boolean
}): {
  disposeDiffModels: () => void
} {
  const { originalModelPath, modifiedModelPath } = params.modelPaths
  const disposeDiffModels = useCallback(() => {
    // Must outlive unmount: Monaco detaches the models only after this commit.
    // react-doctor-disable-next-line react-doctor/effect-needs-cleanup
    window.setTimeout(() => {
      disposeUnattachedMonacoModelPaths(monaco, [originalModelPath, modifiedModelPath])
    }, 0)
  }, [originalModelPath, modifiedModelPath])

  // The previous path's cleanup runs when a refresh changes modelPaths, even if its editor never reached onMount.
  useEffect(() => disposeDiffModels, [disposeDiffModels])

  useEffect(() => {
    if (params.collapsed) {
      disposeDiffModels()
    }
  }, [disposeDiffModels, params.collapsed])

  return { disposeDiffModels }
}
