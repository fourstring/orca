import React, { useRef, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import Editor from '@monaco-editor/react'
import type { editor, IRange } from 'monaco-editor'
import type { MarkdownDocument } from '../../../../../shared/file-listing/file-document'
import { useAppStore } from '@/store/index'
import '@/lib/editor/monaco/monaco-setup'
import { monacoTypographyOptions } from '@/lib/editor/appearance/editor-typography'
import { useEditorTypography } from '@/lib/editor/appearance/use-editor-typography'
import { useContextualCopySetup } from '../contextual-copy/useContextualCopySetup'
import { MonacoGutterContextMenu } from './MonacoGutterContextMenu'
import { isLinuxUserAgent } from '../../../app-shell/platform/user-agent-platform'
import { MAX_TOKENIZATION_LINE_LENGTH } from '@/lib/monaco-languages/monarch-embed-entry-budget'
import { buildFileEditorWordWrapOptions } from './file-editor-word-wrap-options'
import { resolveFileEditorMinimapEnabled } from '../../../../../shared/editor/editor-typography'
import { toEditorModelUri } from '../model-lifetime/identity/editor-model-uri'
import { getEditorModelOwnerKey } from '../model-lifetime/identity/editor-model-owner'
import {
  NO_RESOURCE_EVIDENCE,
  type WorkspaceResource
} from '@/lib/workspace/ownership/workspace-copy-owner'
import { getMonacoAutoHeightForContent, isMonacoAutoHeightCapped } from './monaco-auto-height'
import { monacoFindOptions } from './monaco-find-options'
import { buildEditorUnicodeHighlightOptions } from './editor-unicode-highlight-options'
import { useMonacoRevealScheduler } from './use-monaco-reveal-scheduler'
import * as contentSyncOps from '../model-lifetime/buffer-text/monaco-content-sync'
import { mayPushTabTextIntoModel } from '../model-lifetime/buffer-text/editor-stale-mount-guard'
import { useMonacoContentSyncBridge } from '../model-lifetime/buffer-text/use-monaco-content-sync-bridge'
import { useMonacoMarkdownAnnotations } from '../markdown-source-tools/monaco/use-monaco-markdown-annotations'
import { useMonacoCodeComments } from './use-monaco-code-comments'
import { useMonacoEditorDecorations } from './use-monaco-editor-decorations'
import { useMonacoGitBlame } from '../blame/use-monaco-git-blame'
import { useMonacoEditorMount } from './use-monaco-editor-mount'
import { snapshotMonacoViewState } from './monaco-view-state-persistence'
import { MonacoMarkdownAnnotationOverlay } from '../markdown-source-tools/monaco/MonacoMarkdownAnnotationOverlay'
import { usePluginSyntaxLanguage } from './use-plugin-syntax-language'
import {
  PLUGIN_SYNTAX_EDITOR_OPTIONS,
  applyModelLanguage
} from '@/lib/monaco-languages/plugin-syntax-editor-options'
import { useMonacoTheme } from '@/lib/editor/appearance/use-monaco-theme'
import { useEditorModelRekeyCarry } from '../model-lifetime/identity/editor-model-rekey-carry'
import { useUnownedEditorModelDisposal } from '../model-lifetime/retention/use-unowned-editor-model-disposal'
import { useNewModelLineEnding } from '../model-lifetime/buffer-text/editor-new-model-line-ending'
import { useMonacoLspAttachment } from './use-monaco-lsp-attachment'
import { useMonacoEditorSelectionAgentActions } from '../agent-selection/install-editor-selection-agent-actions'
import { useMonacoInlineChatAnchors } from '../../inline-chat/surfaces/use-monaco-anchors'

type MonacoEditorProps = {
  fileId: string
  filePath: string
  viewStateKey: string
  // Why: identifies the pane for explicit open focus handoffs; omit on surfaces that never receive one.
  viewStateId?: string
  relativePath: string
  content: string
  contentIsDraft?: boolean
  language: string
  onContentChange: (content: string) => void
  onSave: (content: string) => void
  revealLine?: number
  revealColumn?: number
  revealMatchLength?: number
  markdownDocuments?: MarkdownDocument[]
  worktreeId?: string
  /** The open file's tab; its review notes belong to the copy it names. */
  noteSource?: WorkspaceResource
  markdownAnnotationsEnabled?: boolean
  codeCommentsEnabled?: boolean
  conflictDecorationsEnabled?: boolean
  readOnly?: boolean
  // Why: shows another tab's record read-only; never moves its cursor line or takes its reveals.
  passiveMirror?: boolean
  liveTail?: boolean
  autoHeight?: boolean
  inlineChatBaselineText?: string | null
  inlineChatDisabled?: boolean
  inlineChatRequireProvenLiveDraft?: boolean
}

export default function MonacoEditor(props: MonacoEditorProps): React.JSX.Element {
  const { fileId, filePath, viewStateKey, viewStateId, relativePath, content } = props
  const { language: coreLanguage, onContentChange, onSave, markdownDocuments, worktreeId } = props
  const { revealLine, revealColumn, revealMatchLength, inlineChatBaselineText } = props
  const { contentIsDraft = false, noteSource = NO_RESOURCE_EVIDENCE } = props
  const { markdownAnnotationsEnabled = false, codeCommentsEnabled = false } = props
  const { conflictDecorationsEnabled = false, readOnly = false, passiveMirror = false } = props
  const { liveTail = false, autoHeight = false } = props
  const { inlineChatDisabled = false, inlineChatRequireProvenLiveDraft = false } = props
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null)
  const editorContainerRef = useRef<HTMLDivElement | null>(null)
  const [mountedEditor, setMountedEditor] = useState<editor.IStandaloneCodeEditor | null>(null)
  const [autoHeightContentHeight, setAutoHeightContentHeight] = useState<number | null>(null)
  const language = usePluginSyntaxLanguage(filePath, coreLanguage)
  const languageRef = useRef(language)
  useEffect(
    () => applyModelLanguage([mountedEditor?.getModel()], language),
    [mountedEditor, language]
  )
  const unregisterFileSearchSelectionRef = useRef<(() => void) | null>(null)
  const { setupCopy, toastNode } = useContextualCopySetup()
  // Cancel pending throttled writes before snapshotting final scroll on unmount.
  const scrollThrottleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const propsRef = useRef({ relativePath, language, onSave, onContentChange })
  const readOnlyRef = useRef(readOnly)
  const contentSyncMode: contentSyncOps.MonacoContentSyncMode =
    readOnly && liveTail ? 'read-only-live-tail' : contentIsDraft ? 'undoable-draft' : 'undoable'
  const contentSyncModeRef = useRef<contentSyncOps.MonacoContentSyncMode>(contentSyncMode)
  const prevSyncModeRef = useRef(contentSyncMode)

  const settings = useAppStore((s) => s.settings)
  const setPendingEditorReveal = useAppStore((s) => s.setPendingEditorReveal)
  const setEditorCursorLine = useAppStore((s) => s.setEditorCursorLine)
  const typography = useEditorTypography()
  const typographyOptions = useMemo(() => monacoTypographyOptions(typography), [typography])
  // Mirrors Monaco's automatic spacing closely enough to size before mount.
  const autoHeightLineHeight = typography.lineHeight || Math.ceil(typography.fontSize * 1.45)
  const editorWordWrap = settings?.editorWordWrap
  const unownedModelOwnerKey = useMemo(
    () => JSON.stringify([null, `unresolved:${fileId}`]),
    [fileId]
  )
  const modelOwnerKey = useAppStore((state) => {
    const file = state.openFiles?.find((entry) => entry.id === fileId)
    return file ? getEditorModelOwnerKey(file, state) : unownedModelOwnerKey
  })
  const modelUri = useMemo(
    () => toEditorModelUri(filePath, modelOwnerKey),
    [filePath, modelOwnerKey]
  )
  useEditorModelRekeyCarry(fileId, modelUri)
  useUnownedEditorModelDisposal(modelUri, modelOwnerKey === unownedModelOwnerKey)
  useNewModelLineEnding(mountedEditor, modelUri, fileId, language)
  const estimatedAutoHeight = useMemo(
    () => (autoHeight ? getMonacoAutoHeightForContent(content, autoHeightLineHeight) : null),
    [autoHeight, content, autoHeightLineHeight]
  )
  const renderedEditorHeight = autoHeight
    ? (autoHeightContentHeight ?? estimatedAutoHeight ?? 80)
    : null
  const autoHeightUsesInternalScroll =
    autoHeight && isMonacoAutoHeightCapped(renderedEditorHeight, autoHeightLineHeight)
  // The React wrapper skips first post-remount value sync; reconcile retained models from live contentRef, never the possibly stale lastSyncedContentRef.
  const contentRef = useRef(content)
  const { notifySave: notifyLspSave } = useMonacoLspAttachment({
    mountedEditor,
    fileId,
    filePath,
    coreLanguage,
    worktreeId,
    passiveMirror,
    liveTail
  })
  // Refresh before this component's later layout effects and paint so sync bridges and event handlers read current props.
  useLayoutEffect(() => {
    languageRef.current = language
    propsRef.current = {
      relativePath,
      language,
      onSave: (savedContent) => {
        onSave(savedContent)
        notifyLspSave(savedContent)
      },
      onContentChange
    }
    readOnlyRef.current = readOnly
    contentSyncModeRef.current = contentSyncMode
    contentRef.current = content
  })
  const [gutterMenuOpen, setGutterMenuOpen] = useState(false)
  const [gutterMenuPoint, setGutterMenuPoint] = useState({ x: 0, y: 0 })
  const [gutterMenuLine, setGutterMenuLine] = useState(1)
  const [gutterMenuSelection, setGutterMenuSelection] = useState<IRange | null>(null)
  const monacoTheme = useMonacoTheme()

  const { queueReveal, cancelScheduledReveal, clearTransientRevealHighlight } =
    useMonacoRevealScheduler()
  const contentSync = useMonacoContentSyncBridge({
    editorRef,
    mountedEditor,
    content,
    contentRef,
    contentSyncModeRef,
    modelKey: modelUri,
    fileId,
    onContentChange
  })
  const { isApplyingProgrammaticContentRef: applyingRef, lastSyncedContentRef: syncedRef } =
    contentSync
  useLayoutEffect(() => {
    const canPush = () => mayPushTabTextIntoModel(fileId)
    contentSyncOps.syncContentOnModeChange(
      editorRef.current,
      modelUri,
      content,
      contentSyncMode,
      prevSyncModeRef,
      canPush,
      syncedRef,
      applyingRef
    )
  }, [applyingRef, content, contentSyncMode, fileId, modelUri, syncedRef])
  const annotations = useMonacoMarkdownAnnotations({
    mountedEditor,
    editorContainerRef,
    relativePath,
    content,
    language,
    worktreeId,
    noteSource,
    markdownAnnotationsEnabled
  })
  useMonacoCodeComments({
    mountedEditor,
    monacoModelIdentity: modelUri,
    relativePath,
    worktreeId,
    noteSource,
    enabled: codeCommentsEnabled && !passiveMirror && !annotations.shouldShowMarkdownAnnotations
  })

  // Layout cleanup precedes the wrapper’s editor disposal, keeping final scroll readable.
  useLayoutEffect(() => {
    return () => {
      // Cancel throttled writes so stale positions cannot overwrite the final snapshot.
      if (scrollThrottleTimerRef.current !== null) {
        clearTimeout(scrollThrottleTimerRef.current)
        scrollThrottleTimerRef.current = null
      }
      snapshotMonacoViewState(editorRef, viewStateKey)
      cancelScheduledReveal()
      clearTransientRevealHighlight()
      unregisterFileSearchSelectionRef.current?.()
      unregisterFileSearchSelectionRef.current = null
    }
  }, [cancelScheduledReveal, clearTransientRevealHighlight, modelUri, viewStateKey])

  useEffect(() => {
    editorRef.current?.updateOptions({
      ...typographyOptions,
      ...buildFileEditorWordWrapOptions(editorWordWrap),
      readOnly
    })
  }, [typographyOptions, editorWordWrap, readOnly])

  useMonacoGitBlame({
    mountedEditor,
    fileId,
    passiveMirror,
    inlineEnabled: settings?.editorInlineBlame === true
  })
  useMonacoEditorSelectionAgentActions({
    editor: mountedEditor,
    relativePath,
    language,
    worktreeId,
    viewStateId,
    requireProvenLiveDraft: inlineChatRequireProvenLiveDraft,
    inlineChat: {
      fileId,
      ...(noteSource.runtimeEnvironmentId !== undefined
        ? { runtimeEnvironmentId: noteSource.runtimeEnvironmentId }
        : {}),
      ...(inlineChatBaselineText !== undefined ? { baselineText: inlineChatBaselineText } : {}),
      ...(inlineChatDisabled || liveTail || passiveMirror ? { disabled: true } : {})
    }
  })
  useMonacoInlineChatAnchors({
    editor: mountedEditor,
    relativePath,
    fileId,
    worktreeId,
    runtimeEnvironmentId: noteSource.runtimeEnvironmentId,
    baselineText: inlineChatBaselineText,
    liveText: content,
    disabled: inlineChatDisabled || liveTail || passiveMirror
  })

  const decorations = useMonacoEditorDecorations({
    editorRef,
    mountedEditor,
    content,
    language,
    markdownDocuments,
    conflictDecorationsEnabled
  })

  const handleMount = useMonacoEditorMount({
    fileId,
    filePath,
    modelOwnerKey,
    viewStateKey,
    viewStateId,
    passiveMirror,
    worktreeId,
    autoHeight,
    autoHeightLineHeight,
    editorRef,
    editorContainerRef,
    languageRef,
    propsRef,
    readOnlyRef,
    scrollThrottleTimerRef,
    unregisterFileSearchSelectionRef,
    setMountedEditor,
    setAutoHeightContentHeight,
    setEditorCursorLine,
    setupCopy,
    queueReveal,
    contentSync,
    decorations,
    annotations,
    gutterMenu: {
      setGutterMenuOpen,
      setGutterMenuPoint,
      setGutterMenuLine,
      setGutterMenuSelection
    }
  })

  useEffect(() => {
    if (!revealLine || !editorRef.current) {
      return
    }
    const reveal = useAppStore.getState().pendingEditorReveal
    if (reveal?.viewStateId && (reveal.fileId !== fileId || reveal.viewStateId !== viewStateId)) {
      return
    }
    queueReveal(
      editorRef.current,
      revealLine,
      revealColumn ?? 1,
      revealMatchLength ?? 0,
      () => {
        reveal?.onApplied?.()
        // Why: a newer request may arrive during the editor-owned reveal frames.
        if (useAppStore.getState().pendingEditorReveal === reveal) {
          setPendingEditorReveal(null)
        }
      },
      reveal?.canApply
        ? () =>
            useAppStore.getState().pendingEditorReveal === reveal && reveal.canApply?.() !== false
        : undefined
    )
  }, [
    queueReveal,
    revealLine,
    revealColumn,
    revealMatchLength,
    setPendingEditorReveal,
    fileId,
    viewStateId
  ])

  return (
    <div
      ref={editorContainerRef}
      className={autoHeight ? 'relative' : 'relative h-full'}
      style={renderedEditorHeight === null ? undefined : { height: renderedEditorHeight }}
    >
      <MonacoMarkdownAnnotationOverlay
        shouldShowMarkdownAnnotations={annotations.shouldShowMarkdownAnnotations}
        commentPopover={annotations.commentPopover}
        setCommentPopover={annotations.setCommentPopover}
        selectionAnnotationTarget={annotations.selectionAnnotationTarget}
        setSelectionAnnotationTarget={annotations.setSelectionAnnotationTarget}
        onSubmitMarkdownComment={annotations.handleSubmitMarkdownComment}
      />
      <Editor
        key={modelUri}
        height={renderedEditorHeight === null ? '100%' : `${renderedEditorHeight}px`}
        language={language}
        // Use defaultValue because Orca owns later content sync; controlled values would duplicate setValue.
        defaultValue={contentSyncOps.encodeMonacoModelInitialContent(content, contentIsDraft)}
        theme={monacoTheme}
        onMount={handleMount}
        options={{
          dropIntoEditor: { enabled: false },
          // This global option also affects diff and Peek; it is defense in depth, not protection from Monarch embedding recursion below the cap.
          maxTokenizationLineLength: MAX_TOKENIZATION_LINE_LENGTH,
          // Monaco 0.55 forcibly disables diff sub-editor minimaps; only file editors honor this setting.
          minimap: { enabled: resolveFileEditorMinimapEnabled(settings) },
          scrollBeyondLastLine: false,
          ...PLUGIN_SYNTAX_EDITOR_OPTIONS,
          ...buildFileEditorWordWrapOptions(editorWordWrap),
          ...typographyOptions,
          lineNumbers: 'on',
          renderLineHighlight: 'line',
          automaticLayout: true,
          unicodeHighlight: buildEditorUnicodeHighlightOptions(language),
          tabSize: 2,
          readOnly,
          scrollbar: autoHeight
            ? {
                vertical: autoHeightUsesInternalScroll ? 'auto' : 'hidden',
                handleMouseWheel: autoHeightUsesInternalScroll
              }
            : undefined,
          smoothScrolling: true,
          cursorSmoothCaretAnimation: 'off',
          padding: { top: 0 },
          find: monacoFindOptions,
          // Monaco owns rendered lines, so its selection clipboard must enforce the app opt-out independently of the global DOM hook.
          selectionClipboard: settings?.primarySelectionMiddleClickPaste ?? isLinuxUserAgent()
        }}
        // Build a model URI because the React wrapper’s Uri.parse treats Windows drive letters as schemes.
        path={modelUri}
        // Orca owns cursor/scroll restoration; disable the wrapper’s competing view-state map.
        saveViewState={false}
        keepCurrentModel
      />

      {toastNode}
      <MonacoGutterContextMenu
        open={gutterMenuOpen}
        onOpenChange={setGutterMenuOpen}
        onRestoreFocus={() => editorRef.current?.focus()}
        point={gutterMenuPoint}
        line={gutterMenuLine}
        selection={gutterMenuSelection}
        fileId={fileId}
        filePath={filePath}
        relativePath={relativePath}
        worktreeId={worktreeId}
      />
    </div>
  )
}
