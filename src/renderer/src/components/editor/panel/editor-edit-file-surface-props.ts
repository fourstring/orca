import type { MarkdownViewMode, OpenFile } from '@/store/slices/editor/types/open-file'
import type { PendingEditorReveal } from '@/store/slices/editor/types/pending-editor-reveal'
import type { EditorSaveCallOptions } from '../save/queue/editor-save-receipt'
import type { GitStatusEntry } from '../../../../../shared/git/status/git-status-types'
import type { useEditorConflictNavigation } from '../conflict-review/useEditorConflictNavigation'
import type {
  DiffContent,
  FileContent,
  ReloadContentOptions
} from '../loading/editor-panel-content-types'
import type { MarkdownRenderState } from '../markdown/render-mode/markdown-render-mode'
import type { ActivePluginCustomEditor } from '@/store/plugins/file-editors/plugin-custom-editors'

export type EditorEditFileSurfaceBaseProps = {
  activeFile: OpenFile
  viewStateScopeId: string
  editorViewStateKey: string
  diffViewStateKey: string
  pdfViewStateKey: string
  pdfPreferenceKey: string
  fileContent: FileContent | undefined
  diffContent: DiffContent | undefined
  editBuffer: string | undefined
  activeConflictEntry: GitStatusEntry | null
  monacoLanguage: string
  isMarkdown: boolean
  isMermaid: boolean
  isSvg?: boolean
  isCsv: boolean
  isNotebook: boolean
  customEditor?: ActivePluginCustomEditor | null
  mdViewMode: MarkdownViewMode
  inlineMarkdownRenderState: MarkdownRenderState | null
  isChangesMode: boolean
  sideBySide: boolean
  showMarkdownTableOfContents: boolean
  showMarkdownFrontmatter: boolean
  onCloseMarkdownTableOfContents: () => void
  markdownAnnotationsEnabled: boolean
  codeCommentsEnabled?: boolean
  pendingEditorReveal: PendingEditorReveal | null
  getConflictNavigation: ReturnType<typeof useEditorConflictNavigation>
  getMarkdownSourceLineOffset: (frontMatterRaw: string) => number
  handleContentChange: (content: string) => void
  handleDirtyStateHint: (dirty: boolean) => void
  handleSave: (content: string, options?: EditorSaveCallOptions) => Promise<boolean>
  reloadContent: (file: OpenFile, options?: ReloadContentOptions) => void
}

export function matchesPendingEditorReveal(
  reveal: PendingEditorReveal | null,
  file: Pick<OpenFile, 'id' | 'filePath'>,
  viewStateId: string
): reveal is PendingEditorReveal {
  const sameView = reveal !== null && (!reveal.viewStateId || reveal.viewStateId === viewStateId)
  return sameView && (reveal.fileId ? reveal.fileId === file.id : reveal.filePath === file.filePath)
}
