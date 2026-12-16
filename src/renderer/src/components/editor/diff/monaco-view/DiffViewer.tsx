import { NO_RESOURCE_EVIDENCE } from '@/lib/workspace/ownership/workspace-copy-owner'
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { DiffEditor, type DiffOnMount } from '@monaco-editor/react'
import type { IDisposable, editor } from 'monaco-editor'
import { useAppStore } from '@/store/index'
import {
  diffViewStateCache,
  setWithLRU
} from '@/components/editor/model-lifetime/retention/editor-view-state-cache'
import { monacoTypographyOptions } from '@/lib/editor/appearance/editor-typography'
import { useEditorTypography } from '@/lib/editor/appearance/use-editor-typography'
import { useContextualCopySetup } from '../../contextual-copy/useContextualCopySetup'
import { useTranslate } from '@/i18n/use-translate'
import { applyDiffEditorLineNumberOptions } from './diff-editor-line-number-options'
import {
  installEditorSaveShortcut,
  installMonacoEditorFindShortcut
} from '../../commands/editor-shortcuts'
import { diffEditorScrollbarOptions } from './diff-editor-scrollbar-options'
import { LargeDiffFallback } from '../large-files/LargeDiffFallback'
import { useDiffViewerLargeDiffLifecycle } from '../large-files/useDiffViewerLargeDiffLifecycle'
import { useDiffViewerFirstChangeAutoScroll } from './useDiffViewerFirstChangeAutoScroll'
import { getDiffViewerLargeDiffSaveAction } from '../large-files/diff-viewer-large-diff-save-action'
import type { DiffViewerProps } from './diff-viewer-props'
import { buildDiffEditorWhitespaceOptions } from './diff-editor-whitespace-options'
import {
  buildDiffEditorWordWrapOptions,
  syncDiffEditorOriginalWordWrap
} from './diff-editor-word-wrap-options'
import { buildDiffEditorHideUnchangedOptions } from './diff-editor-hide-unchanged-options'
import { restoreDiffViewStateWhileLayoutSettles } from './diff-view-state-restore'
import { useDiffEditorRegistration } from '../review/diff-navigation-context'
import { preserveDiffViewStateAcrossModelSwaps } from './diff-model-swap-view-state'
import { monacoFindOptions } from '../../monaco/monaco-find-options'
import { buildEditorUnicodeHighlightOptions } from '../../monaco/editor-unicode-highlight-options'
import { usePluginSyntaxLanguage } from '../../monaco/use-plugin-syntax-language'
import {
  PLUGIN_SYNTAX_EDITOR_OPTIONS,
  applyModelLanguage
} from '@/lib/monaco-languages/plugin-syntax-editor-options'
import { useMonacoTheme } from '@/lib/editor/appearance/use-monaco-theme'
import { cn } from '@/lib/class-names'
import { wholeFileDiffTintClass } from './whole-file-diff-tint'
import { syncKeptDiffModelsOnMount } from './diff-kept-model-content-sync'
import { stripLeadingUtf8Bom } from '../../../../../../shared/inline-chat/inline-chat-path-validation'
import { normalizeToModelEol } from '../../model-lifetime/buffer-text/monaco-content-sync'
import { useDiffViewerComments } from './use-diff-viewer-comments'
import { useDiffViewerLspProjection } from './use-diff-viewer-lsp-projection'
import { useDiffViewerSelection } from '../../agent-selection/install-editor-selection-agent-actions'
import {
  buildDiffViewerInlineChatSelectionMeta,
  useDiffEditorEffectiveSideBySide,
  useDiffInlineChatAnchors,
  useDiffViewerRenderLimit
} from './diff-viewer-inline-chat-state'

type DiffEditorHandle = editor.IStandaloneDiffEditor

export default function DiffViewer(props: DiffViewerProps): React.JSX.Element {
  const { modelKey, modelOwnerKey, sideBySide, editable, filePath, relativePath } = props
  const { originalContent, modifiedContent, language: coreLanguage, worktreeId } = props
  const { onContentChange, onSave, noteSource = NO_RESOURCE_EVIDENCE } = props
  const t = useTranslate()
  const diffWordWrap = useAppStore((s) => s.settings?.diffWordWrap)
  const diffShowWhitespace = useAppStore((s) => s.settings?.diffShowWhitespace)
  const diffCollapseUnchangedRegions = useAppStore((s) => s.settings?.diffCollapseUnchangedRegions)
  const monacoTheme = useMonacoTheme()
  const diffTypography = useEditorTypography('diff')
  const language = usePluginSyntaxLanguage(filePath, coreLanguage)

  const diffEditorRef = useRef<DiffEditorHandle | null>(null)
  const [mountedDiffEditor, setMountedDiffEditor] = useState<DiffEditorHandle | null>(null)
  const [lastEmittedModified, setLastEmittedModified] = useState<string | null>(null)
  const pendingControlledModifiedRef = useRef<string | null>(null)
  // Keep raw BOM on initial mount (createModel populates _buffer._bom) and strip on controlled updates so executeEdits never injects literal U+FEFF.
  const controlledModified =
    mountedDiffEditor && editable && modifiedContent !== lastEmittedModified
      ? stripLeadingUtf8Bom(modifiedContent)
      : modifiedContent
  const prevControlledModifiedRef = useRef(controlledModified)
  useLayoutEffect(() => {
    const prev = prevControlledModifiedRef.current
    prevControlledModifiedRef.current = controlledModified
    if (
      mountedDiffEditor &&
      editable &&
      controlledModified !== prev &&
      mountedDiffEditor.getModifiedEditor().getValue() !== controlledModified
    ) {
      pendingControlledModifiedRef.current = controlledModified
    }
  }, [mountedDiffEditor, editable, controlledModified])
  useEffect(() => {
    pendingControlledModifiedRef.current = null
  }, [mountedDiffEditor, editable, controlledModified])
  const { registerDiffEditor, unregisterDiffEditor } = useDiffEditorRegistration()
  const lineNumberOptionsSubRef = useRef<{ dispose: () => void } | null>(null)
  const wordWrapOptionsSubRef = useRef<{ dispose: () => void } | null>(null)
  const viewStateRestoreRef = useRef<IDisposable | null>(null)
  const wordWrapMountFrameRef = useRef(0)
  const diffWordWrapRef = useRef(diffWordWrap)
  const modifiedEditor = mountedDiffEditor?.getModifiedEditor() ?? null
  useEffect(() => {
    const models = diffEditorRef.current?.getModel()
    applyModelLanguage([models?.original, models?.modified], language)
  }, [modifiedEditor, language])

  const renderLimit = useDiffViewerRenderLimit(
    modelOwnerKey,
    props.inlineChatViewStateId ?? null,
    props.largeDiffRenderLimit,
    originalContent,
    modifiedContent
  )

  const disposeOptionSubs = useCallback(() => {
    cancelAnimationFrame(wordWrapMountFrameRef.current)
    lineNumberOptionsSubRef.current?.dispose()
    lineNumberOptionsSubRef.current = null
    wordWrapOptionsSubRef.current?.dispose()
    wordWrapOptionsSubRef.current = null
  }, [])

  const resetMountedDiffEditor = useCallback(
    (expected?: DiffEditorHandle) => {
      const active = diffEditorRef.current
      if (expected && active !== expected) {
        return
      }
      disposeOptionSubs()
      viewStateRestoreRef.current = null
      diffEditorRef.current = null
      pendingControlledModifiedRef.current = null
      if (active) {
        unregisterDiffEditor(active)
      }
      setMountedDiffEditor(null)
      setLastEmittedModified(null)
    },
    [disposeOptionSubs, unregisterDiffEditor]
  )

  const currentDiffModelPaths = useDiffViewerLargeDiffLifecycle({
    limited: renderLimit.limited,
    modelKey,
    modelOwnerKey,
    originalModelKey: props.originalModelKey,
    modifiedModelKey: props.modifiedModelKey,
    filePath,
    originalFilePath: props.originalFilePath,
    diffEditorRef,
    onEnterFallback: resetMountedDiffEditor
  })

  const { notifySave: notifyLspSave } = useDiffViewerLspProjection({
    mountedDiffEditor,
    filePath,
    originalFilePath: props.originalFilePath,
    coreLanguage,
    editable,
    worktreeId: props.lspScope?.worktreeId ?? worktreeId,
    workspaceRootPath: props.workspaceRootPath,
    noteSource: props.lspScope?.noteSource ?? noteSource,
    originalModelPath: currentDiffModelPaths.originalModelPath,
    modifiedModelPath: currentDiffModelPaths.modifiedModelPath
  })

  // A draft keeps its captured owner across a same-tab rename but saves under the file's current path.
  const propsRef = useRef({ relativePath, language, onSave, originalContent, modifiedContent })
  const onSaveRef = useRef(onSave)
  const onContentChangeRef = useRef(onContentChange)
  // Snapshot on layout cleanup before unmount, avoiding scroll-time writes.
  useLayoutEffect(() => {
    const wrappedSave = onSave
      ? (savedContent: string) => {
          const outcome = onSave(savedContent)
          if (outcome && typeof outcome === 'object' && 'then' in outcome) {
            void outcome.then((saved) => {
              if (saved !== false) {
                notifyLspSave(savedContent, { isAsyncSnapshot: true })
              }
            })
          } else {
            notifyLspSave(savedContent)
          }
        }
      : undefined
    propsRef.current = {
      relativePath,
      language,
      onSave: wrappedSave,
      originalContent,
      modifiedContent
    }
    onSaveRef.current = wrappedSave
    onContentChangeRef.current = onContentChange
    diffWordWrapRef.current = diffWordWrap
  })

  const { pendingScrollForThisViewer } = useDiffViewerComments({
    worktreeId,
    noteSource,
    relativePath,
    modifiedEditor,
    monacoModelIdentity: currentDiffModelPaths.modifiedModelPath,
    limited: renderLimit.limited,
    onAddLineComment: props.onAddLineComment,
    commentableLineNumbers: props.commentableLineNumbers,
    addLineCommentLabel: props.addLineCommentLabel,
    addLineCommentPlaceholder: props.addLineCommentPlaceholder
  })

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

  const { setupCopy, toastNode } = useContextualCopySetup()
  const effectiveSideBySide = useDiffEditorEffectiveSideBySide(
    diffEditorRef,
    mountedDiffEditor,
    sideBySide
  )
  const baseSel = buildDiffViewerInlineChatSelectionMeta({
    fileRepoHeadSha: props.fileRepoHeadSha,
    relativePath,
    originalRelativePath: props.originalRelativePath,
    language,
    worktreeId,
    viewStateId: props.inlineChatViewStateId ?? null,
    modelOwnerKey,
    runtimeEnvironmentId: noteSource.runtimeEnvironmentId,
    effectiveSideBySide,
    baseDisabled: (props.inlineChatDisabled ?? false) || renderLimit.limited || !modelOwnerKey,
    originalDisabled: props.inlineChatOriginalDisabled ?? false,
    modifiedDisabled: props.inlineChatModifiedDisabled ?? false,
    modifiedRequireProvenLiveDraft: props.inlineChatModifiedRequireLiveDraft ?? false,
    baselineText: props.inlineChatBaselineText
  })
  const sel = {
    ...baseSel,
    originalInlineChat: { ...baseSel.originalInlineChat, baselineText: originalContent }
  }
  useDiffViewerSelection(diffEditorRef, modifiedEditor, sel)
  useDiffInlineChatAnchors(mountedDiffEditor, sel, originalContent, modifiedContent)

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
      modifiedEditor.onDidDispose(() => resetMountedDiffEditor(diffEditor))
      diffEditor.onDidDispose(preserveDiffViewStateAcrossModelSwaps(diffEditor).dispose)
      // Before the content listener attaches, so reconciling never reads as a user edit.
      syncKeptDiffModelsOnMount(diffEditor, propsRef)
      if (editable && modifiedEditor.getValue() === propsRef.current.modifiedContent) {
        setLastEmittedModified(propsRef.current.modifiedContent)
      }

      setupCopy(originalEditor, monaco, filePath, propsRef)
      setupCopy(modifiedEditor, monaco, filePath, propsRef)
      setMountedDiffEditor(diffEditor)

      // Restore cursor and selection across both panes alongside scroll.
      const savedViewState = diffViewStateCache.get(modelKey)
      viewStateRestoreRef.current = savedViewState
        ? restoreDiffViewStateWhileLayoutSettles(diffEditor, savedViewState)
        : null
      // Auto-scroll runs separately after decorator view zones mount.

      if (editable) {
        const modelContentSub = modifiedEditor.onDidChangeModelContent(() => {
          const current = modifiedEditor.getValue()
          const pending = pendingControlledModifiedRef.current
          if (pending !== null) {
            const model = modifiedEditor.getModel()
            const expected = model ? normalizeToModelEol(pending, model, current) : pending
            if (current === expected) {
              pendingControlledModifiedRef.current = null
              setLastEmittedModified(null)
              return
            }
          }
          setLastEmittedModified(current)
          onContentChangeRef.current?.(current)
        })
        const cleanups = [
          installEditorSaveShortcut(modifiedEditor.getContainerDomNode(), () =>
            onSaveRef.current?.(modifiedEditor.getValue())
          ),
          installMonacoEditorFindShortcut(originalEditor),
          installMonacoEditorFindShortcut(modifiedEditor),
          () => modelContentSub.dispose()
        ]
        // Shortcut bridges and model subscriptions belong to this diff instance.
        modifiedEditor.onDidDispose(() => cleanups.forEach((cleanup) => cleanup()))
        modifiedEditor.focus()
      } else {
        diffEditor.focus()
      }
    },
    [
      editable,
      setupCopy,
      modelKey,
      filePath,
      sideBySide,
      registerDiffEditor,
      resetMountedDiffEditor
    ]
  )

  // Snapshot on layout cleanup before unmount, avoiding scroll-time writes.
  useLayoutEffect(
    () => () => {
      const currentViewState = diffEditorRef.current?.saveViewState()
      if (currentViewState) {
        setWithLRU(diffViewStateCache, modelKey, currentViewState)
      }
    },
    [modelKey]
  )

  useEffect(() => {
    cancelAnimationFrame(wordWrapMountFrameRef.current)
    const diffEditor = diffEditorRef.current
    if (diffEditor) {
      lineNumberOptionsSubRef.current?.dispose()
      lineNumberOptionsSubRef.current = applyDiffEditorLineNumberOptions(diffEditor, sideBySide)
      wordWrapOptionsSubRef.current?.dispose()
      wordWrapOptionsSubRef.current = syncDiffEditorOriginalWordWrap(diffEditor, diffWordWrap)
    }
    return disposeOptionSubs
  }, [diffWordWrap, sideBySide, disposeOptionSubs])

  // Why: @monaco-editor/react calls updateOptions whenever this object's identity changes.
  const editorOptions = useMemo<editor.IDiffEditorConstructionOptions>(
    () => ({
      dropIntoEditor: { enabled: false },
      readOnly: !editable,
      originalEditable: false,
      renderSideBySide: sideBySide,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      ...PLUGIN_SYNTAX_EDITOR_OPTIONS,
      ...monacoTypographyOptions(diffTypography),
      lineNumbers: 'on',
      ...buildDiffEditorWordWrapOptions(diffWordWrap),
      ...buildDiffEditorWhitespaceOptions(diffShowWhitespace),
      ...buildDiffEditorHideUnchangedOptions(diffCollapseUnchangedRegions),
      automaticLayout: true,
      renderOverviewRuler: true,
      scrollbar: diffEditorScrollbarOptions,
      padding: { top: 0 },
      find: monacoFindOptions,
      unicodeHighlight: buildEditorUnicodeHighlightOptions(language)
    }),
    [
      language,
      editable,
      sideBySide,
      diffTypography,
      diffWordWrap,
      diffShowWhitespace,
      diffCollapseUnchangedRegions
    ]
  )

  const saveProps = {
    editable,
    modifiedContent,
    onSave,
    saveContentAvailable: props.largeDiffSaveContentAvailable
  }
  const diffClass = cn(
    'code-editor-backdrop',
    wholeFileDiffTintClass(originalContent, modifiedContent)
  )

  return (
    <div className="flex flex-col flex-1 min-h-0">
      <div className="flex-1 min-h-0 relative">
        {renderLimit.limited ? (
          <LargeDiffFallback
            filePath={relativePath}
            renderLimit={renderLimit}
            action={getDiffViewerLargeDiffSaveAction(saveProps, t)}
          />
        ) : (
          <DiffEditor
            height="100%"
            // Why: the overview ruler column is unpainted; it shows this surface, not the app's.
            className={diffClass}
            language={language}
            original={originalContent}
            modified={controlledModified}
            theme={monacoTheme}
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
      {toastNode}
    </div>
  )
}
