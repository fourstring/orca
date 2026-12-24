import type { OpenFile } from '@/store/slices/editor/types/open-file'
import {
  WORKTREE_OWNER_NOT_READY_ERROR,
  type DiffContent,
  type FileContent
} from './editor-panel-content-types'
import { isHostSelectorNotFoundError } from './useEditorPanelFileLoadRetry'

export type EditorActiveViewReadiness = 'loading' | 'ready' | 'failed'

const readinessByViewKey = new Map<string, EditorActiveViewReadiness>()
const listeners = new Set<() => void>()

const viewKeyOf = (tabId: string, fileId: string): string => `${tabId}\0${fileId}`

function isTransientRetryableFileLoadError(fileContent: FileContent): boolean {
  return (
    fileContent.loadError === WORKTREE_OWNER_NOT_READY_ERROR ||
    isHostSelectorNotFoundError(fileContent)
  )
}

/** Classify the active visible editor surface across Monaco, diff, markdown, media, CSV, and custom editors. */
export function computeEditorActiveViewReadiness(
  activeFile: Pick<OpenFile, 'mode' | 'conflict'>,
  fileContent: FileContent | undefined,
  diffContent: DiffContent | undefined,
  isChangesMode: boolean
): EditorActiveViewReadiness | null {
  if (activeFile.mode === 'edit') {
    if (activeFile.conflict?.kind === 'conflict-placeholder') {
      return 'ready'
    }
    if (!fileContent) {
      return 'loading'
    }
    if (fileContent.loadError) {
      return isTransientRetryableFileLoadError(fileContent) ? 'loading' : 'failed'
    }
    if (isChangesMode) {
      return !diffContent ? 'loading' : diffContent.loadError ? 'failed' : 'ready'
    }
    return 'ready'
  }
  if (activeFile.mode === 'diff') {
    return !diffContent ? 'loading' : diffContent.loadError ? 'failed' : 'ready'
  }
  if (activeFile.mode === 'markdown-preview') {
    return !fileContent
      ? 'loading'
      : fileContent.loadError
        ? isTransientRetryableFileLoadError(fileContent)
          ? 'loading'
          : 'failed'
        : 'ready'
  }
  return null
}

export function reportEditorActiveViewReadiness(
  tabId: string,
  fileId: string,
  state: EditorActiveViewReadiness | null
): void {
  const key = viewKeyOf(tabId, fileId)
  const prev = readinessByViewKey.get(key) ?? null
  if (prev === state) {
    return
  }
  if (state === null) {
    readinessByViewKey.delete(key)
  } else {
    readinessByViewKey.set(key, state)
  }
  listeners.forEach((listener) => listener())
}

export function getEditorActiveViewReadiness(
  tabId: string,
  fileId: string
): EditorActiveViewReadiness | null {
  return readinessByViewKey.get(viewKeyOf(tabId, fileId)) ?? null
}

export function subscribeEditorActiveViewReadiness(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Observe an active view until it settles on `ready` for one paint frame, or fails/cancels. */
export function observeEditorActiveViewReady(params: {
  readonly tabId: string
  readonly fileId: string
  readonly getViewReadiness: (tabId: string, fileId: string) => EditorActiveViewReadiness | null
  readonly subscribeViewReadiness: (listener: () => void) => () => void
  readonly nextFrame: (callback: () => void) => () => void
  readonly stillValid: () => boolean
  readonly onReady: () => void
  readonly onFailed: () => void
  readonly onCancelled: () => void
}): () => void {
  const { tabId, fileId, getViewReadiness, subscribeViewReadiness, nextFrame, stillValid } = params
  let cancelFrame = () => {}
  let frameScheduled = false
  let disposed = false
  let unsub = () => {}
  const cancelPendingFrame = (): void => {
    if (frameScheduled) {
      cancelFrame()
      cancelFrame = () => {}
      frameScheduled = false
    }
  }
  const dispose = (): void => {
    if (disposed) {
      return
    }
    disposed = true
    cancelPendingFrame()
    unsub()
    unsub = () => {}
  }
  const check = (): void => {
    if (disposed) {
      return
    }
    if (!stillValid()) {
      dispose()
      params.onCancelled()
      return
    }
    const readiness = getViewReadiness(tabId, fileId)
    if (readiness === 'failed') {
      dispose()
      params.onFailed()
      return
    }
    if (readiness !== 'ready') {
      cancelPendingFrame()
      return
    }
    if (frameScheduled) {
      return
    }
    frameScheduled = true
    cancelFrame = nextFrame(() => {
      frameScheduled = false
      if (disposed) {
        return
      }
      if (!stillValid()) {
        dispose()
        params.onCancelled()
        return
      }
      const latest = getViewReadiness(tabId, fileId)
      if (latest === 'failed') {
        dispose()
        params.onFailed()
      } else if (latest === 'ready') {
        dispose()
        params.onReady()
      }
    })
  }
  check()
  if (!disposed) {
    unsub = subscribeViewReadiness(check)
  }
  return dispose
}
