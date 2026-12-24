import { ownedEditorFileId } from '../../workspace-session/workspace-session-pane-ownership'
import {
  EDITOR_DIFF_DRAFT_KEY_PREFIX,
  editorDiffDraftKey,
  editorFileKey
} from '../editor-tabs/workspace-layout-editor-tab-file'
import type { LayoutEditorView } from '../editor-tabs/layout-editor-view'
import type { EditorDraft } from '../persistence/workspace-layout-beside'
import type { PublishedEditorFile, PublishedWorkspaceLayout } from './workspace-layout-published'

function rekeyServerBaseDraftKey(key: string, environmentId: string): string {
  if (!key.startsWith('editor::')) {
    return key
  }
  const parts = key.split(':')
  if (parts.length !== 4 || parts[0] !== 'editor' || parts[1] !== '') {
    return key
  }
  try {
    const runtimeKey = decodeURIComponent(parts[2]!)
    const filePath = decodeURIComponent(parts[3]!)
    return runtimeKey === environmentId ? key : ownedEditorFileId(filePath, '', environmentId)
  } catch {
    return key
  }
}

function rekeyServerEditorDraftKey(key: string, environmentId: string): string {
  if (key.startsWith(EDITOR_DIFF_DRAFT_KEY_PREFIX)) {
    const inner = key.slice(EDITOR_DIFF_DRAFT_KEY_PREFIX.length)
    const rekeyed = rekeyServerBaseDraftKey(inner, environmentId)
    return rekeyed === inner ? key : `${EDITOR_DIFF_DRAFT_KEY_PREFIX}${rekeyed}`
  }
  return rekeyServerBaseDraftKey(key, environmentId)
}

export function desktopEditorDrafts(
  layout: PublishedWorkspaceLayout,
  environmentId: string,
  mapFile: (file: PublishedEditorFile, envId: string) => PublishedEditorFile,
  mapViewFile: (file: LayoutEditorView['file'], envId: string) => LayoutEditorView['file']
): Record<string, EditorDraft> | undefined {
  const drafts = layout.editorDrafts
  if (!drafts) {
    return undefined
  }
  const entries = Object.entries(drafts)
  if (entries.length === 0) {
    return undefined
  }
  const rekey = new Map<string, string>()
  for (const file of layout.editorFiles) {
    rekey.set(editorFileKey(file), editorFileKey(mapFile(file, environmentId)))
  }
  for (const tab of layout.tabs) {
    const file = tab.editorView?.file
    if (file) {
      const from = editorFileKey(file)
      if (!rekey.has(from)) {
        rekey.set(from, editorFileKey(mapViewFile(file, environmentId)))
      }
      if (
        tab.kind === 'diff' &&
        tab.editorView?.view.mode === 'diff' &&
        tab.editorView.view.diffSource === 'unstaged' &&
        file.readOnly !== true
      ) {
        const fromDiff = editorDiffDraftKey(file)
        if (!rekey.has(fromDiff)) {
          rekey.set(fromDiff, editorDiffDraftKey(mapViewFile(file, environmentId)))
        }
      }
    }
  }
  const out: Record<string, EditorDraft> = {}
  for (const [key, draft] of entries) {
    out[rekey.get(key) ?? rekeyServerEditorDraftKey(key, environmentId)] = draft
  }
  return out
}
