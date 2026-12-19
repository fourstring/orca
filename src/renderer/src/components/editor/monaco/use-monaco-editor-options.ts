import { useMemo } from 'react'
import { isLinuxUserAgent } from '@/app-shell/platform/user-agent-platform'
import { monacoTypographyOptions } from '@/lib/editor/appearance/editor-typography'
import { useEditorTypography } from '@/lib/editor/appearance/use-editor-typography'
import { MAX_TOKENIZATION_LINE_LENGTH } from '@/lib/monaco-languages/monarch-embed-entry-budget'
import { PLUGIN_SYNTAX_EDITOR_OPTIONS } from '@/lib/monaco-languages/plugin-syntax-editor-options'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { resolveFileEditorMinimapEnabled } from '../../../../../shared/editor/editor-typography'
import { buildEditorUnicodeHighlightOptions } from './editor-unicode-highlight-options'
import { buildFileEditorWordWrapOptions } from './file-editor-word-wrap-options'
import { getMonacoAutoHeightForContent, isMonacoAutoHeightCapped } from './monaco-auto-height'
import { monacoFindOptions } from './monaco-find-options'
import { MONACO_TOP_PADDING } from './monaco-surface-insets'

export function useMonacoEditorOptions(params: {
  autoHeight: boolean
  autoHeightContentHeight: number | null
  content: string
  language: string
  readOnly: boolean
}) {
  const { autoHeight, autoHeightContentHeight, content, language, readOnly } = params
  const editorWordWrap = useAppStoreKey('settings', (s) => s?.editorWordWrap)
  const minimapEnabled = useAppStoreKey('settings', resolveFileEditorMinimapEnabled)
  const selectionClipboard = useAppStoreKey(
    'settings',
    (settings) => settings?.primarySelectionMiddleClickPaste ?? isLinuxUserAgent()
  )
  const typography = useEditorTypography()
  const typographyOptions = useMemo(() => monacoTypographyOptions(typography), [typography])
  // Mirrors Monaco's automatic spacing closely enough to size before mount.
  const autoHeightLineHeight = typography.lineHeight || Math.ceil(typography.fontSize * 1.45)
  const estimatedAutoHeight = useMemo(
    () => (autoHeight ? getMonacoAutoHeightForContent(content, autoHeightLineHeight) : null),
    [autoHeight, content, autoHeightLineHeight]
  )
  const renderedEditorHeight = autoHeight
    ? (autoHeightContentHeight ?? estimatedAutoHeight ?? 80)
    : null
  const autoHeightUsesInternalScroll =
    autoHeight && isMonacoAutoHeightCapped(renderedEditorHeight, autoHeightLineHeight)

  // Memoize options so @monaco-editor/react does not call editor.updateOptions() on every keystroke.
  const editorOptions = useMemo(
    () => ({
      dropIntoEditor: { enabled: false },
      // This global option also affects diff and Peek; it is defense in depth, not protection from Monarch embedding recursion below the cap.
      maxTokenizationLineLength: MAX_TOKENIZATION_LINE_LENGTH,
      // Monaco 0.55 forcibly disables diff sub-editor minimaps; only file editors honor this setting.
      minimap: { enabled: minimapEnabled },
      scrollBeyondLastLine: false,
      ...PLUGIN_SYNTAX_EDITOR_OPTIONS,
      ...buildFileEditorWordWrapOptions(editorWordWrap),
      ...typographyOptions,
      lineNumbers: 'on' as const,
      renderLineHighlight: 'line' as const,
      automaticLayout: true,
      unicodeHighlight: buildEditorUnicodeHighlightOptions(language),
      tabSize: 2,
      readOnly,
      linkedEditing: !readOnly,
      scrollbar: autoHeight
        ? {
            vertical: autoHeightUsesInternalScroll ? ('auto' as const) : ('hidden' as const),
            handleMouseWheel: autoHeightUsesInternalScroll
          }
        : undefined,
      smoothScrolling: true,
      cursorSmoothCaretAnimation: 'off' as const,
      padding: autoHeight ? { top: 0 } : MONACO_TOP_PADDING,
      find: monacoFindOptions,
      // Monaco owns rendered lines, so its selection clipboard must enforce the app opt-out independently of the global DOM hook.
      selectionClipboard
    }),
    [
      autoHeight,
      autoHeightUsesInternalScroll,
      editorWordWrap,
      language,
      minimapEnabled,
      readOnly,
      selectionClipboard,
      typographyOptions
    ]
  )

  return { autoHeightLineHeight, renderedEditorHeight, editorOptions }
}
