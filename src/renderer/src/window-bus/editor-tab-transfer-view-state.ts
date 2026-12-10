import { useAppStore } from '@/store/index'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { MovedEditorTabViewState } from './editor-tab-transfer-payload'

/** Matches EditorPanel's frontmatter/TOC key: markdown previews read from their source document id. */
export function markdownDocumentStateKey(
  file: Pick<OpenFile, 'id' | 'mode' | 'markdownPreviewSourceFileId' | 'filePath'>
): string {
  return file.mode === 'markdown-preview'
    ? (file.markdownPreviewSourceFileId ?? file.filePath)
    : file.id
}

export function captureMovedViewState(
  state: ReturnType<typeof useAppStore.getState>,
  file: Pick<OpenFile, 'id' | 'mode' | 'markdownPreviewSourceFileId' | 'filePath'>
): MovedEditorTabViewState | undefined {
  const docKey = markdownDocumentStateKey(file)
  const viewState: MovedEditorTabViewState = {
    ...(state.markdownViewMode[file.id] !== undefined
      ? { markdownViewMode: state.markdownViewMode[file.id] }
      : {}),
    ...(state.markdownRichModeSizeOverride[file.id] === true
      ? { markdownRichModeSizeOverride: true }
      : {}),
    ...(state.editorViewMode[file.id] !== undefined
      ? { editorViewMode: state.editorViewMode[file.id] }
      : {}),
    ...(typeof state.editorCursorLine[file.id] === 'number'
      ? { editorCursorLine: state.editorCursorLine[file.id] }
      : {}),
    ...(state.markdownFrontmatterVisible[docKey] !== undefined
      ? { markdownFrontmatterVisible: state.markdownFrontmatterVisible[docKey] }
      : {}),
    ...(state.markdownTableOfContentsVisible[docKey] !== undefined
      ? { markdownTableOfContentsVisible: state.markdownTableOfContentsVisible[docKey] }
      : {})
  }
  return Object.keys(viewState).length > 0 ? viewState : undefined
}

export function applyMovedViewState(
  file: Pick<OpenFile, 'id' | 'mode' | 'markdownPreviewSourceFileId' | 'filePath'>,
  viewState: MovedEditorTabViewState | undefined
): void {
  if (!viewState) {
    return
  }
  const store = useAppStore.getState()
  const docKey = markdownDocumentStateKey(file)
  if (viewState.markdownViewMode !== undefined) {
    store.setMarkdownViewMode(file.id, viewState.markdownViewMode)
  }
  if (viewState.markdownRichModeSizeOverride !== undefined) {
    store.setMarkdownRichModeSizeOverride(file.id, viewState.markdownRichModeSizeOverride)
  }
  if (viewState.editorViewMode !== undefined) {
    store.setEditorViewMode(file.id, viewState.editorViewMode)
  }
  if (typeof viewState.editorCursorLine === 'number') {
    store.setEditorCursorLine(file.id, viewState.editorCursorLine)
  }
  if (viewState.markdownFrontmatterVisible !== undefined) {
    store.setMarkdownFrontmatterVisible(docKey, viewState.markdownFrontmatterVisible)
  }
  if (viewState.markdownTableOfContentsVisible !== undefined) {
    store.setMarkdownTableOfContentsVisible(docKey, viewState.markdownTableOfContentsVisible)
  }
}
