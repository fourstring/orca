import { NO_RESOURCE_EVIDENCE } from '@/lib/workspace/ownership/workspace-copy-owner'
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { DiffEditor, type DiffOnMount } from '@monaco-editor/react'
import type { IDisposable, editor } from 'monaco-editor'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { useContextualCopySetup } from '../../contextual-copy/useContextualCopySetup'
import { useTranslate } from '@/i18n/use-translate'
import { applyDiffEditorLineNumberOptions } from './diff-editor-line-number-options'
import {
  installEditorSaveShortcut,
  installMonacoDiffHistoryBindings,
  installMonacoEditorFindShortcut,
  registerDiffNavigationContexts
} from '../../commands/editor-shortcuts'
import { LargeDiffFallback } from '../large-files/LargeDiffFallback'
import { getLargeDiffRenderLimit } from '../../../../../../shared/source-control/diff/large-diff-render-limit'
import { useDiffViewerLargeDiffLifecycle } from '../large-files/useDiffViewerLargeDiffLifecycle'
import { useDiffViewerFirstChangeAutoScroll } from './useDiffViewerFirstChangeAutoScroll'
import { getDiffViewerLargeDiffSaveAction } from '../large-files/diff-viewer-large-diff-save-action'
import type { DiffViewerProps } from './diff-viewer-props'
import { syncDiffEditorOriginalWordWrap } from './diff-editor-word-wrap-options'
import { restoreAndFocusMountedDiffEditor, snapshotDiffViewState } from './diff-view-state-restore'
import { useDiffEditorRegistration } from '../review/diff-navigation-context'
import { preserveDiffViewStateAcrossModelSwaps } from './diff-model-swap-view-state'
import { MONACO_CARD_INSET_CLASS } from '../../monaco/monaco-surface-insets'
import { VimStatusBar } from '../../monaco/VimStatusBar'
import { usePluginSyntaxLanguage } from '../../monaco/use-plugin-syntax-language'
import { applyModelLanguage } from '@/lib/monaco-languages/plugin-syntax-editor-options'
import { useMonacoTheme } from '@/lib/editor/appearance/use-monaco-theme'
import { wholeFileDiffTintClass } from './whole-file-diff-tint'
import { syncKeptDiffModelsOnMount } from './diff-kept-model-content-sync'
import {
  onDiffModelEdit,
  useDiffModelDiskLineEnding,
  useDiffModelLineEnding
} from './diff-model-line-ending'
import { useOpenFileNewModelLineEnding } from '../../model-lifetime/buffer-text/editor-new-model-line-ending'
import { useDiffViewerEditorOptions } from './use-diff-viewer-editor-options'
import { useDiffViewerOptionSync } from './use-diff-viewer-option-sync'
import { diffModelContents } from './diff-model-file-text'
import { useEditorAutoFocusOwnerRef } from '../../commands/editor-command-owner-context'
import { useMountedEditorPendingFocus } from '../../commands/pending-editor-focus-request'
import { useDiffViewerComments } from './use-diff-viewer-comments'
import { useDiffViewerLspProjection } from './use-diff-viewer-lsp-projection'

export default function DiffViewer({
  modelKey,
  modelOwnerKey,
  viewStateId,
  originalModelKey,
  modifiedModelKey,
  originalContent,
  modifiedContent,
  savedContent,
  language: coreLanguage,
  filePath,
  originalFilePath,
  relativePath,
  sideBySide,
  editable,
  worktreeId,
  workspaceRootPath,
  noteSource = NO_RESOURCE_EVIDENCE,
  lspScope,
  onAddLineComment,
  commentableLineNumbers,
  addLineCommentLabel,
  addLineCommentPlaceholder,
  onContentChange,
  onSave,
  largeDiffRenderLimit,
  largeDiffSaveContentAvailable,
  disposeModelsOnUnmount = false
}: DiffViewerProps): React.JSX.Element {
  const t = useTranslate()
  const autoFocusOwnerRef = useEditorAutoFocusOwnerRef()
  const diffWordWrap = useAppStoreKey('settings', (settings) => settings?.diffWordWrap)
  const monacoTheme = useMonacoTheme()
  const language = usePluginSyntaxLanguage(filePath, coreLanguage)

  const diffEditorRef = useRef<editor.IStandaloneDiffEditor | null>(null)
  const [mountedDiffEditor, setMountedDiffEditor] = useState<editor.IStandaloneDiffEditor | null>(
    null
  )
  const { registerDiffEditor, unregisterDiffEditor } = useDiffEditorRegistration()
  const lineNumberOptionsSubRef = useRef<{ dispose: () => void } | null>(null)
  const wordWrapOptionsSubRef = useRef<{ dispose: () => void } | null>(null)
  const diffHistoryCleanupRef = useRef<(() => void) | null>(null)
  const viewStateRestoreRef = useRef<IDisposable | null>(null)
  const wordWrapMountFrameRef = useRef(0)
  const diffWordWrapRef = useRef(diffWordWrap)
  useLayoutEffect(() => {
    diffWordWrapRef.current = diffWordWrap
  }, [diffWordWrap])
  const [modifiedEditor, setModifiedEditor] = useState<editor.IStandaloneCodeEditor | null>(null)
  const editableFileId = editable ? modelOwnerKey : undefined
  const newModelLineEnding = useOpenFileNewModelLineEnding(editableFileId)
  useDiffModelLineEnding(editable ? modifiedEditor : null, newModelLineEnding, language)
  useDiffModelDiskLineEnding(modifiedEditor, editableFileId, modifiedContent)
  useEffect(() => {
    const models = diffEditorRef.current?.getModel()
    applyModelLanguage([models?.original, models?.modified], language, filePath)
  }, [modifiedEditor, language, filePath])
  useEffect(() => {
    const diffEditor = diffEditorRef.current
    if (!diffEditor || !modifiedEditor || !worktreeId) {
      return
    }
    return registerDiffNavigationContexts(diffEditor, { worktreeId, filePath, relativePath })
  }, [modifiedEditor, worktreeId, filePath, relativePath, modelKey, modelOwnerKey])

  const renderLimit = useMemo(
    () => largeDiffRenderLimit ?? getLargeDiffRenderLimit({ originalContent, modifiedContent }),
    [largeDiffRenderLimit, originalContent, modifiedContent]
  )

  const handleEnterLargeDiffFallback = useCallback(() => {
    // Fallback disposes Monaco; clear refs before decorators or save handlers can use them.
    lineNumberOptionsSubRef.current?.dispose()
    lineNumberOptionsSubRef.current = null
    cancelAnimationFrame(wordWrapMountFrameRef.current)
    wordWrapOptionsSubRef.current?.dispose()
    wordWrapOptionsSubRef.current = null
    diffHistoryCleanupRef.current?.()
    diffHistoryCleanupRef.current = null
    viewStateRestoreRef.current = null
    // Capture the exact instance before clearing; unregister ignores stale identities.
    const fallenBackEditor = diffEditorRef.current
    diffEditorRef.current = null
    if (fallenBackEditor) {
      unregisterDiffEditor(fallenBackEditor)
    }
    setMountedDiffEditor(null)
    setModifiedEditor(null)
  }, [unregisterDiffEditor])

  const { setupCopy, toastNode } = useContextualCopySetup()

  const currentDiffModelPaths = useDiffViewerLargeDiffLifecycle({
    limited: renderLimit.limited,
    modelKey,
    modelOwnerKey,
    originalModelKey,
    modifiedModelKey,
    filePath,
    originalFilePath,
    diffEditorRef,
    onEnterFallback: handleEnterLargeDiffFallback
  })

  const { notifySave: notifyLspSave } = useDiffViewerLspProjection({
    mountedDiffEditor,
    filePath,
    originalFilePath,
    coreLanguage,
    editable,
    worktreeId: lspScope?.worktreeId ?? worktreeId,
    workspaceRootPath,
    noteSource: lspScope?.noteSource ?? noteSource,
    originalModelPath: currentDiffModelPaths.originalModelPath,
    modifiedModelPath: currentDiffModelPaths.modifiedModelPath
  })

  const handleSave = useMemo(
    () =>
      onSave
        ? (savedText: string) => {
            const outcome = onSave(savedText)
            if (outcome && typeof outcome === 'object' && 'then' in outcome) {
              void outcome.then((saved) => {
                if (saved !== false) {
                  notifyLspSave(savedText, { isAsyncSnapshot: true })
                }
              })
            } else {
              notifyLspSave(savedText)
            }
          }
        : undefined,
    [notifyLspSave, onSave]
  )

  // A draft keeps its captured owner across a same-tab rename but saves under the file's current path.
  const contents = diffModelContents(originalContent, modifiedContent, savedContent)
  const props = { relativePath, language, onSave: handleSave, onContentChange, ...contents }
  const propsRef = useRef(props)
  useLayoutEffect(() => {
    propsRef.current = props
  })
  const { pendingScrollForThisViewer } = useDiffViewerComments({
    worktreeId,
    noteSource,
    relativePath,
    modifiedEditor,
    monacoModelIdentity: currentDiffModelPaths.modifiedModelPath,
    limited: renderLimit.limited,
    onAddLineComment,
    commentableLineNumbers,
    addLineCommentLabel,
    addLineCommentPlaceholder
  })

  // Note navigation scrolls after the cached restore; end the settle window so it can't pull the view back.
  useEffect(() => {
    if (pendingScrollForThisViewer) {
      viewStateRestoreRef.current?.dispose()
    }
  }, [pendingScrollForThisViewer, modifiedEditor])

  useDiffViewerFirstChangeAutoScroll({
    diffEditorRef,
    modifiedEditor,
    modelKey,
    pendingScrollCommentId: pendingScrollForThisViewer
  })

  const handleMount: DiffOnMount = useCallback(
    (diffEditor, monaco) => {
      diffEditorRef.current = diffEditor
      registerDiffEditor(diffEditor)
      // Monaco applies its inline wrap override after mount when width is known.
      wordWrapMountFrameRef.current = requestAnimationFrame(() => {
        if (diffEditorRef.current !== diffEditor) {
          return
        }
        wordWrapOptionsSubRef.current?.dispose()
        wordWrapOptionsSubRef.current = syncDiffEditorOriginalWordWrap(
          diffEditor,
          diffWordWrapRef.current
        )
      })
      lineNumberOptionsSubRef.current?.dispose()
      lineNumberOptionsSubRef.current = applyDiffEditorLineNumberOptions(diffEditor, sideBySide)

      const originalEditor = diffEditor.getOriginalEditor()
      const modifiedEditor = diffEditor.getModifiedEditor()
      modifiedEditor.onDidDispose(() => {
        if (diffEditorRef.current !== diffEditor) {
          return
        }
        cancelAnimationFrame(wordWrapMountFrameRef.current)
        lineNumberOptionsSubRef.current?.dispose()
        lineNumberOptionsSubRef.current = null
        wordWrapOptionsSubRef.current?.dispose()
        wordWrapOptionsSubRef.current = null
        diffHistoryCleanupRef.current?.()
        diffHistoryCleanupRef.current = null
        viewStateRestoreRef.current = null
        unregisterDiffEditor(diffEditor)
        diffEditorRef.current = null
        setMountedDiffEditor(null)
        setModifiedEditor(null)
      })
      diffEditor.onDidDispose(preserveDiffViewStateAcrossModelSwaps(diffEditor).dispose)
      // Before the content listener attaches, so reconciling never reads as a user edit.
      syncKeptDiffModelsOnMount(diffEditor, propsRef)

      setupCopy(originalEditor, monaco, filePath, propsRef)
      setupCopy(modifiedEditor, monaco, filePath, propsRef)
      diffHistoryCleanupRef.current?.()
      diffHistoryCleanupRef.current = installMonacoDiffHistoryBindings(diffEditor)
      setMountedDiffEditor(diffEditor)
      setModifiedEditor(modifiedEditor)

      if (editable) {
        const readText = () => propsRef.current.fileText(modifiedEditor.getValue())
        const cleanupSaveShortcut = installEditorSaveShortcut(
          modifiedEditor.getContainerDomNode(),
          () => propsRef.current.onSave?.(readText())
        )
        const cleanupOriginalFindShortcut = installMonacoEditorFindShortcut(originalEditor)
        const cleanupModifiedFindShortcut = installMonacoEditorFindShortcut(modifiedEditor)
        const modelContentSub = onDiffModelEdit(modifiedEditor, () =>
          propsRef.current.onContentChange?.(readText())
        )
        modifiedEditor.onDidDispose(() => {
          // Shortcut bridges and model subscriptions belong to this diff instance.
          cleanupSaveShortcut()
          cleanupOriginalFindShortcut()
          cleanupModifiedFindShortcut()
          modelContentSub.dispose()
        })
      }
      // Restore cursor/selection alongside scroll and focus only when this mount owns focus.
      viewStateRestoreRef.current = restoreAndFocusMountedDiffEditor({
        diffEditor,
        editable: Boolean(editable),
        modelKey,
        modelOwnerKey,
        viewStateId,
        worktreeId,
        autoFocusOwnerRef
      })
    },
    [
      autoFocusOwnerRef,
      editable,
      setupCopy,
      modelKey,
      modelOwnerKey,
      viewStateId,
      worktreeId,
      filePath,
      sideBySide,
      registerDiffEditor,
      unregisterDiffEditor
    ]
  )

  const focusMountedDiffEditor = useCallback(
    () => (editable ? diffEditorRef.current?.getModifiedEditor() : diffEditorRef.current)?.focus(),
    [editable]
  )
  useMountedEditorPendingFocus({
    mounted: modifiedEditor !== null && !renderLimit.limited,
    fileId: modelOwnerKey ?? modelKey,
    worktreeId,
    viewStateId: viewStateId ?? modelKey,
    autoFocusOwnerRef,
    focus: focusMountedDiffEditor
  })
  useLayoutEffect(
    () => () => snapshotDiffViewState(diffEditorRef.current, modelKey, modelOwnerKey, viewStateId),
    [modelKey, modelOwnerKey, viewStateId]
  )
  useDiffViewerOptionSync({
    diffEditorRef,
    wordWrapMountFrameRef,
    lineNumberOptionsSubRef,
    wordWrapOptionsSubRef,
    sideBySide,
    diffWordWrap,
    transientModelKey: disposeModelsOnUnmount ? modelKey : null
  })
  const editorOptions = useDiffViewerEditorOptions(language, editable, sideBySide, diffWordWrap)

  return (
    // Why: the overview ruler column is unpainted; it shows this editor surface, not the app's.
    <div
      data-editor-monaco-surface={renderLimit.limited ? undefined : 'true'}
      className={`flex flex-col flex-1 min-h-0 ${renderLimit.limited ? '' : MONACO_CARD_INSET_CLASS}`}
    >
      <div className="flex-1 min-h-0 relative">
        {renderLimit.limited ? (
          <LargeDiffFallback
            filePath={relativePath}
            renderLimit={renderLimit}
            action={getDiffViewerLargeDiffSaveAction(
              {
                editable,
                modifiedContent,
                onSave: handleSave,
                saveContentAvailable: largeDiffSaveContentAvailable
              },
              t
            )}
          />
        ) : (
          <DiffEditor
            height="100%"
            className={wholeFileDiffTintClass(originalContent, modifiedContent)}
            language={language}
            original={originalContent}
            modified={contents.modelText}
            theme={monacoTheme}
            loading={t('auto.components.editor.EditorContent.b2735221f5', 'Loading...')}
            onMount={handleMount}
            // Tab-owned models preserve modified undo across Changes-mode HEAD rotations.
            originalModelPath={currentDiffModelPaths.originalModelPath}
            modifiedModelPath={currentDiffModelPaths.modifiedModelPath}
            keepCurrentOriginalModel
            keepCurrentModifiedModel
            options={editorOptions}
          />
        )}
      </div>
      {editable && !renderLimit.limited && modifiedEditor && handleSave && (
        <VimStatusBar
          editor={modifiedEditor}
          onSave={handleSave}
          getFileText={() => contents.fileText(modifiedEditor.getValue())}
        />
      )}
      {toastNode}
    </div>
  )
}
