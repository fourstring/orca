import { useCallback, useEffect, useRef } from 'react'
import { monaco } from '@/lib/editor/monaco/monaco-setup'
import {
  disposeUnattachedMonacoModelPaths,
  type DiffViewerModelPaths
} from '../monaco-view/diff-monaco-model-disposal'

// Dispose virtualized rows’ models on unmount/collapse so remounts cannot leak detached models.
export function useDiffSectionModelLifecycle(params: {
  modelPaths: DiffViewerModelPaths
  collapsed: boolean
}): {
  disposeDiffModels: () => void
  setSectionRootNode: (node: HTMLDivElement | null) => void
} {
  const { originalModelPath, modifiedModelPath } = params.modelPaths
  const disposeDiffModels = useCallback(() => {
    window.setTimeout(() => {
      disposeUnattachedMonacoModelPaths(monaco, [originalModelPath, modifiedModelPath])
    }, 0)
  }, [originalModelPath, modifiedModelPath])
  const disposeDiffModelsRef = useRef(disposeDiffModels)
  // Keep callback-ref dispose path on the latest disposer without render-time mutation.
  useEffect(() => {
    disposeDiffModelsRef.current = disposeDiffModels
  }, [disposeDiffModels])

  const setSectionRootNode = useCallback((node: HTMLDivElement | null): void => {
    if (node) {
      return
    }
    disposeDiffModelsRef.current()
  }, [])

  useEffect(() => {
    if (params.collapsed) {
      disposeDiffModels()
    }
  }, [disposeDiffModels, params.collapsed])

  return { disposeDiffModels, setSectionRootNode }
}
