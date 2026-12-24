import React, { useCallback, useRef, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import Editor from '@monaco-editor/react'
import type { editor, IRange } from 'monaco-editor'
import { firstOpenFileById } from '@/store/slices/editor/tabs/workspace-editor-files'
import { useAppStore } from '@/store/index'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import '@/lib/editor/monaco/monaco-setup'
import { useContextualCopySetup } from '../contextual-copy/useContextualCopySetup'
import { MonacoGutterContextMenu } from './MonacoGutterContextMenu'
import { toEditorModelUri } from '../model-lifetime/identity/editor-model-uri'
import { getEditorModelOwnerKey } from '../model-lifetime/identity/editor-model-owner'
import { NO_RESOURCE_EVIDENCE } from '@/lib/workspace/ownership/workspace-copy-owner'
import { MONACO_CARD_INSET_CLASS } from './monaco-surface-insets'
import { useMonacoEditorOptions } from './use-monaco-editor-options'
import { useMonacoRevealScheduler } from './use-monaco-reveal-scheduler'
import { modelRevealPosition } from './monaco-reveal-range'
import type { MonacoContentSyncMode } from '../model-lifetime/buffer-text/monaco-content-sync'
import { useMonacoContentSyncBridge } from '../model-lifetime/buffer-text/use-monaco-content-sync-bridge'
import { useMonacoMarkdownAnnotations } from '../markdown-source-tools/monaco/use-monaco-markdown-annotations'
import { useMonacoCodeComments } from './use-monaco-code-comments'
import { useMonacoEditorDecorations } from './use-monaco-editor-decorations'
import { useMonacoGitBlame } from '../blame/use-monaco-git-blame'
import { useMonacoEditorMount } from './use-monaco-editor-mount'
import {
  discardMonacoViewStateHandoffOnReveal,
  snapshotMonacoViewState
} from './monaco-view-state-persistence'
import { useEditorAutoFocusOwnerRef } from '../commands/editor-command-owner-context'
import { useMountedEditorPendingFocus } from '../commands/pending-editor-focus-request'
import { MonacoMarkdownAnnotationOverlay } from '../markdown-source-tools/monaco/MonacoMarkdownAnnotationOverlay'
import { usePluginSyntaxLanguage } from './use-plugin-syntax-language'
import { applyModelLanguage } from '@/lib/monaco-languages/plugin-syntax-editor-options'
import { useMonacoTheme } from '@/lib/editor/appearance/use-monaco-theme'
import { useMonacoNavigationModelContext } from './use-monaco-navigation-model-context'
import { useEditorModelRekeyCarry } from '../model-lifetime/identity/editor-model-rekey-carry'
import { useUnownedEditorModelDisposal } from '../model-lifetime/retention/use-unowned-editor-model-disposal'
import { useNewModelLineEnding } from '../model-lifetime/buffer-text/editor-new-model-line-ending'
import { useMonacoLspAttachment } from './use-monaco-lsp-attachment'
import { runLspAwareEditorSave } from './lsp-aware-editor-save'
import { useTranslate } from '@/i18n/use-translate'
import { JsonSchemaProblems } from './JsonSchemaProblems'
import { VimStatusBar } from './VimStatusBar'
import { appStoreActions } from '@/store/actions'
import { useMonacoEditorInlineChat } from './monaco-inline-chat-binding'
import type { MonacoEditorProps } from './monaco-editor-props'

export default function MonacoEditor({
  fileId,
  filePath,
  viewStateKey,
  viewStateId,
  relativePath,
  content,
  language: coreLanguage,
  onContentChange,
  onSave,
  revealLine,
  revealColumn,
  revealMatchLength,
  markdownDocuments,
  worktreeId,
  noteSource = NO_RESOURCE_EVIDENCE,
  markdownAnnotationsEnabled = false,
  codeCommentsEnabled = false,
  conflictDecorationsEnabled = false,
  readOnly = false,
  passiveMirror = false,
  liveTail = false,
  autoHeight = false,
  inlineChatBaselineText,
  inlineChatDisabled = false,
  inlineChatRequireProvenLiveDraft = false
}: MonacoEditorProps): React.JSX.Element {
  const t = useTranslate()
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null)
  const editorContainerRef = useRef<HTMLDivElement | null>(null)
  const [mountedEditor, setMountedEditor] = useState<editor.IStandaloneCodeEditor | null>(null)
  const [autoHeightContentHeight, setAutoHeightContentHeight] = useState<number | null>(null)
  const language = usePluginSyntaxLanguage(filePath, coreLanguage)
  const languageRef = useRef(language)
  useEffect(
    () => applyModelLanguage([mountedEditor?.getModel()], language, filePath),
    [mountedEditor, language, filePath]
  )
  const unregisterFileSearchSelectionRef = useRef<(() => void) | null>(null)
  const { setupCopy, toastNode } = useContextualCopySetup()
  // Cancel pending throttled writes before snapshotting final scroll on unmount.
  const scrollThrottleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const propsRef = useRef({ relativePath, language, onSave, onContentChange })
  const readOnlyRef = useRef(readOnly)
  const contentSyncMode: MonacoContentSyncMode =
    readOnly && liveTail ? 'read-only-live-tail' : 'undoable'
  const contentSyncModeRef = useRef<MonacoContentSyncMode>(contentSyncMode)

  const inlineBlameEnabled = useAppStoreKey('settings', (s) => s?.editorInlineBlame === true)
  const { setPendingEditorReveal, setEditorCursorLine } = appStoreActions
  const { autoHeightLineHeight, renderedEditorHeight, editorOptions } = useMonacoEditorOptions({
    autoHeight,
    autoHeightContentHeight,
    content,
    language,
    readOnly
  })
  const unownedModelOwnerKey = useMemo(
    () => JSON.stringify([null, `unresolved:${fileId}`]),
    [fileId]
  )
  const modelOwnerKey = useAppStore((state) => {
    const file = state.openFiles && firstOpenFileById(state.openFiles, fileId)
    return file ? getEditorModelOwnerKey(file, state) : unownedModelOwnerKey
  })
  const externalSource = useAppStoreKey('openFiles', (openFiles) => {
    const openFile = openFiles && firstOpenFileById(openFiles, fileId)
    return openFile?.readOnly === true && openFile.lspExternalDefinitionToken
      ? ('lsp-definition' as const)
      : undefined
  })
  const modelUri = useMemo(
    () => toEditorModelUri(filePath, modelOwnerKey),
    [filePath, modelOwnerKey]
  )
  useMonacoNavigationModelContext({
    mountedEditor,
    modelUri,
    fileId,
    worktreeId,
    filePath,
    relativePath,
    externalSource
  })
  useEditorModelRekeyCarry(fileId, modelUri)
  useUnownedEditorModelDisposal(modelUri, modelOwnerKey === unownedModelOwnerKey)
  useNewModelLineEnding(mountedEditor, modelUri, fileId, language)
  // The React wrapper skips first post-remount value sync; reconcile retained models from live contentRef, never the possibly stale lastSyncedContentRef.
  const contentRef = useRef(content)
  const { captureSaveSnapshot: captureLspSaveSnapshot } = useMonacoLspAttachment({
    mountedEditor,
    fileId,
    filePath,
    coreLanguage,
    worktreeId,
    passiveMirror,
    liveTail
  })
  const handleSave = useCallback(
    (diskContent: string) => {
      void runLspAwareEditorSave({
        diskContent,
        getModel: () => editorRef.current?.getModel(),
        captureSaveSnapshot: captureLspSaveSnapshot,
        onSave
      })
    },
    [captureLspSaveSnapshot, onSave]
  )
  // Refresh before this component's later layout effects and paint so sync bridges and event handlers read current props.
  useLayoutEffect(() => {
    languageRef.current = language
    propsRef.current = { relativePath, language, onSave: handleSave, onContentChange }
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

  const autoFocusOwnerRef = useEditorAutoFocusOwnerRef()
  const focusMountedEditor = useCallback(() => {
    editorRef.current?.focus()
  }, [])
  useMountedEditorPendingFocus({
    mounted: mountedEditor !== null && !passiveMirror,
    fileId,
    worktreeId,
    viewStateId,
    autoFocusOwnerRef,
    focus: focusMountedEditor
  })

  // Layout cleanup precedes the wrapper’s editor disposal, keeping final scroll readable.
  useLayoutEffect(() => {
    return () => {
      // Cancel throttled writes so stale positions cannot overwrite the final snapshot.
      if (scrollThrottleTimerRef.current !== null) {
        clearTimeout(scrollThrottleTimerRef.current)
        scrollThrottleTimerRef.current = null
      }
      snapshotMonacoViewState(editorRef, viewStateKey, fileId, viewStateId)
      cancelScheduledReveal()
      clearTransientRevealHighlight()
      unregisterFileSearchSelectionRef.current?.()
      unregisterFileSearchSelectionRef.current = null
    }
  }, [
    cancelScheduledReveal,
    clearTransientRevealHighlight,
    fileId,
    modelUri,
    viewStateId,
    viewStateKey
  ])

  useMonacoGitBlame({
    mountedEditor,
    fileId,
    passiveMirror,
    inlineEnabled: inlineBlameEnabled
  })

  useMonacoEditorInlineChat({
    editor: mountedEditor,
    fileId,
    relativePath,
    language,
    worktreeId,
    viewStateId,
    runtimeEnvironmentId: noteSource.runtimeEnvironmentId,
    content,
    disabled: inlineChatDisabled || liveTail || passiveMirror,
    baselineText: inlineChatBaselineText,
    requireProvenLiveDraft: inlineChatRequireProvenLiveDraft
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
    discardMonacoViewStateHandoffOnReveal(fileId, viewStateId)
    const target = modelRevealPosition(contentRef.current, {
      line: revealLine,
      column: revealColumn ?? 1,
      lfPosition: reveal?.lfPosition
    })
    queueReveal(
      editorRef.current,
      target.line,
      target.column,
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
      data-editor-monaco-surface={autoHeight ? undefined : 'true'}
      className={
        autoHeight
          ? 'relative'
          : `relative grid h-full grid-cols-1 grid-rows-[minmax(0,1fr)_auto] ${MONACO_CARD_INSET_CLASS}`
      }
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
        defaultValue={content}
        theme={monacoTheme}
        loading={t('auto.components.editor.EditorContent.b2735221f5', 'Loading...')}
        onMount={handleMount}
        options={editorOptions}
        // Build a model URI because the React wrapper’s Uri.parse treats Windows drive letters as schemes.
        path={modelUri}
        // Orca owns cursor/scroll restoration; disable the wrapper’s competing view-state map.
        saveViewState={false}
        keepCurrentModel
      />
      {!readOnly && !autoHeight && mountedEditor && (
        <VimStatusBar editor={mountedEditor} onSave={handleSave} />
      )}

      {toastNode}
      {language === 'json' && !autoHeight && <JsonSchemaProblems editor={mountedEditor} />}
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
