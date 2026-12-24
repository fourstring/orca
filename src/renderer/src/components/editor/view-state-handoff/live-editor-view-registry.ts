import type {
  TabViewStateAnchor,
  TabViewStateKind,
  TabViewStateMode
} from '../../../../../shared/window-ownership/tab-view-state-handoff'

export type LiveEditorViewCaptureResult = {
  readonly kind: TabViewStateKind
  readonly mode: TabViewStateMode
  readonly anchor: TabViewStateAnchor
  readonly contentVersion?: string
}

export type LiveEditorViewReader = () => LiveEditorViewCaptureResult | null

const liveReaders = new Map<string, LiveEditorViewReader>()

const registryKey = (fileId: string, viewStateScopeId: string): string =>
  JSON.stringify([fileId, viewStateScopeId])

export function registerLiveEditorView(
  fileId: string,
  viewStateScopeId: string,
  reader: LiveEditorViewReader
): () => void {
  const key = registryKey(fileId, viewStateScopeId)
  liveReaders.set(key, reader)
  return () => {
    if (liveReaders.get(key) === reader) {
      liveReaders.delete(key)
    }
  }
}

export function readLiveEditorView(
  fileId: string,
  viewStateScopeId: string
): LiveEditorViewCaptureResult | null {
  const reader = liveReaders.get(registryKey(fileId, viewStateScopeId))
  if (!reader) {
    return null
  }
  try {
    return reader()
  } catch {
    return null
  }
}

export function clearLiveEditorViewRegistry(): void {
  liveReaders.clear()
}
