import { pathSpellingMatcher } from '../../../../../../shared/git/status/git-path-decoration'
import { lazyWorktreeHostFoldsUnicodeSpellings } from '@/runtime/hosts/platform/worktree-host-folds-unicode-spellings'
import { NO_RESOURCE_EVIDENCE } from '@/lib/workspace/ownership/workspace-copy-owner'
import { useDiffCommentView } from '../../../diff-comments/use-diff-comment-owner'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { DiffOnMount } from '@monaco-editor/react'
import type { editor as monacoEditor } from 'monaco-editor'
import { detectLanguage } from '../../../../../../shared/editor-language/editor-language-detect'
import { joinPath } from '@/lib/path'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { useEditorTypography } from '@/lib/editor/appearance/use-editor-typography'
import { useDiffCommentDecorator } from '../../../diff-comments/useDiffCommentDecorator'
import { applyDiffEditorLineNumberOptions } from '../monaco-view/diff-editor-line-number-options'
import { getDiffSectionMonacoModelPaths } from '../monaco-view/diff-monaco-model-disposal'
import { DiffSectionHeader } from './DiffSectionHeader'
import { isDiffComment } from '@/lib/source-control/review/comments/diff-comment-compat'
import { DiffSectionBody, type DiffSectionLspSaveBridge } from './DiffSectionBody'
import { useDiffSectionLayoutMetrics } from './useDiffSectionLayoutMetrics'
import { useDiffSectionFallbackCleanup } from './useDiffSectionFallbackCleanup'
import { submitDiffSectionComment } from './diff-section-comment-submit'
import { useDiffSectionVisibility, type DiffSectionItemProps } from './diff-section-item-props'
import { InlineChatSectionDrawer } from '../../../inline-chat/InlineChatSectionDrawer'
import { useDiffSectionModelLifecycle } from './use-diff-section-model-lifecycle'
import { Collapse } from '@/components/ui/collapse'
import { DiffSectionSaveConflictBar } from './DiffSectionSaveConflictBar'
import { useCombinedDiffSectionSelection } from './use-combined-diff-section-selection'
import { useDiffModelLineEnding } from '../monaco-view/diff-model-line-ending'
import { isEditableDiffSection } from './diff-section-types'
import {
  attachDiffSectionEditableBindings,
  attachDiffSectionHeightObserver
} from './diff-section-mount-bindings'
import { appStoreActions } from '@/store/actions'

export const DiffSectionItem = memo(function DiffSectionItem({
  section,
  index,
  isBranchMode,
  sideBySide,
  isDark,
  sectionHeight,
  worktreeId,
  workspaceRootPath,
  combinedDiffFileId,
  viewStateId,
  toggleSideBySide,
  isSurfaceVisible = true,
  noteSource = NO_RESOURCE_EVIDENCE,
  newModelLineEnding = null,
  loadSection,
  loadDeferredSection,
  retrySection,
  toggleSection,
  openSection,
  openSectionTitle,
  onOpenPreview,
  previewTarget,
  renderHeaderTrailingContent,
  imageUploadAddress,
  onAddLineComment,
  addLineCommentLabel,
  addLineCommentPlaceholder,
  inlineComments,
  getCommentableLineNumbers,
  setSectionHeights,
  setSections,
  modifiedEditorsRef,
  handleSectionSaveRef
}: DiffSectionItemProps): React.JSX.Element {
  const diffTypography = useEditorTypography('diff')
  const diffWordWrap = useAppStoreKey('settings', (settings) => settings?.diffWordWrap)
  const diffShowWhitespace = useAppStoreKey('settings', (settings) => settings?.diffShowWhitespace)
  // One read: the stable notes array and the copy it belongs to; filter below so unrelated writes don't invalidate.
  const { owner: commentOwner, comments: allDiffComments } = useDiffCommentView(
    worktreeId,
    noteSource
  )
  const addDiffComment = appStoreActions.addDiffComment
  const deleteDiffComment = appStoreActions.deleteDiffComment
  const updateDiffComment = appStoreActions.updateDiffComment
  const scrollToDiffCommentId = useAppStoreKey('scrollToDiffCommentId')
  const setScrollToDiffCommentId = appStoreActions.setScrollToDiffCommentId
  const diffComments = useMemo(() => {
    const matchesPath = pathSpellingMatcher(
      section.path,
      lazyWorktreeHostFoldsUnicodeSpellings(worktreeId ?? null)
    )
    return (allDiffComments ?? []).filter((c) => isDiffComment(c) && matchesPath(c.filePath))
  }, [allDiffComments, section.path, worktreeId])
  const language = detectLanguage(section.path)
  const isEditable = isEditableDiffSection(section)
  const resolvedFilePath = workspaceRootPath
    ? joinPath(workspaceRootPath, section.path)
    : section.path
  const originalRelPath = section.oldPath ?? section.path
  const resolvedOriginalFilePath = workspaceRootPath
    ? joinPath(workspaceRootPath, originalRelPath)
    : originalRelPath
  const sectionModelPaths = useMemo(
    () =>
      getDiffSectionMonacoModelPaths({
        worktreeKey: worktreeId ?? 'review',
        sectionKey: section.key,
        contentGeneration: section.contentGeneration ?? 0,
        filePath: resolvedFilePath,
        originalFilePath: resolvedOriginalFilePath
      }),
    [resolvedFilePath, resolvedOriginalFilePath, section.contentGeneration, section.key, worktreeId]
  )

  const [mountedDiffEditor, setMountedDiffEditor] =
    useState<monacoEditor.IStandaloneDiffEditor | null>(null)
  const [modifiedEditor, setModifiedEditor] = useState<monacoEditor.ICodeEditor | null>(null)
  useDiffModelLineEnding(isEditable ? modifiedEditor : null, newModelLineEnding, language)
  const diffEditorRef = useRef<monacoEditor.IStandaloneDiffEditor | null>(null)
  const lineNumberOptionsSubRef = useRef<{ dispose: () => void } | null>(null)
  const lspSaveBridgeRef = useRef<DiffSectionLspSaveBridge | null>(null)
  const latestSaveContextRef = useRef({ index })
  useLayoutEffect(() => {
    latestSaveContextRef.current = { index }
  }, [index])
  const saveSectionAndNotifyLsp = useCallback(
    async (mode?: 'overwrite'): Promise<void> => {
      const { index: curIndex } = latestSaveContextRef.current
      const lspSnapshot = lspSaveBridgeRef.current?.captureSaveSnapshot() ?? null
      const committed: { receipt: { modelText?: string; syncedVersion?: number } | null } = {
        receipt: null
      }
      const saved = await handleSectionSaveRef.current(curIndex, mode, {
        capturePreWriteLspSnapshot: () => lspSnapshot?.captureCurrent?.() ?? null,
        onCommitted: (receipt) => {
          committed.receipt = receipt
        }
      })
      if (saved !== false && lspSnapshot?.notifySave) {
        lspSnapshot.notifySave(committed.receipt?.modelText ?? lspSnapshot.text, {
          isAsyncSnapshot: true,
          savedVersion: committed.receipt?.syncedVersion ?? lspSnapshot.version
        })
      }
    },
    [handleSectionSaveRef]
  )
  const hasLineCommentAction = Boolean(worktreeId || onAddLineComment)
  const { disposeDiffModels } = useDiffSectionModelLifecycle({
    modelPaths: sectionModelPaths,
    collapsed: section.collapsed
  })
  const { lineStats, sectionBodyHeight, useIntrinsicImageHeight, isLargeDiffLimited } =
    useDiffSectionLayoutMetrics({ section, sectionHeight })

  // Forward only this section’s scroll target to avoid waking unrelated decorators.
  const pendingScrollForThisSection = useMemo(() => {
    if (!scrollToDiffCommentId) {
      return null
    }
    return diffComments.some((c) => c.id === scrollToDiffCommentId) ? scrollToDiffCommentId : null
  }, [scrollToDiffCommentId, diffComments])

  const handleCreateComment = useCallback(
    async ({
      lineNumber,
      startLine,
      body
    }: {
      lineNumber: number
      startLine?: number
      body: string
    }): Promise<boolean> => {
      return submitDiffSectionComment({
        owner: commentOwner,
        addDiffComment,
        body,
        onAddLineComment,
        target: { lineNumber, startLine },
        section,
        worktreeId
      })
    },
    [commentOwner, addDiffComment, onAddLineComment, section, worktreeId]
  )

  useDiffCommentDecorator({
    imageUploadAddress,
    captureCreateComment: !onAddLineComment,
    commentOwner,
    editor: hasLineCommentAction ? modifiedEditor : null,
    monacoModelIdentity: sectionModelPaths.modifiedModelPath,
    filePath: section.path,
    worktreeId: worktreeId ?? '',
    comments: inlineComments ?? (worktreeId ? diffComments : []),
    commentableLineNumbers: getCommentableLineNumbers?.(section),
    addButtonLabel: addLineCommentLabel,
    addNoteShortcutEnabled: hasLineCommentAction,
    onCreateComment: handleCreateComment,
    draftPlaceholder: addLineCommentPlaceholder,
    draftSubmitLabel: addLineCommentLabel,
    canOpenDraft: !isLargeDiffLimited && (commentOwner !== null || Boolean(onAddLineComment)),
    onDeleteComment: (id) => {
      if (worktreeId) {
        void (commentOwner && deleteDiffComment(commentOwner, id))
      }
    },
    onUpdateComment: worktreeId
      ? (id, body) =>
          commentOwner ? updateDiffComment(commentOwner, id, body) : Promise.resolve(false)
      : undefined,
    pendingScrollCommentId: pendingScrollForThisSection,
    onPendingScrollConsumed: () => setScrollToDiffCommentId(null)
  })

  useEffect(() => {
    const diffEditor = diffEditorRef.current
    if (!diffEditor) {
      return
    }
    lineNumberOptionsSubRef.current?.dispose()
    lineNumberOptionsSubRef.current = applyDiffEditorLineNumberOptions(diffEditor, sideBySide)
    return () => {
      lineNumberOptionsSubRef.current?.dispose()
      lineNumberOptionsSubRef.current = null
    }
  }, [sideBySide])

  useDiffSectionFallbackCleanup({
    disposeDiffModels,
    index,
    isLargeDiffLimited,
    setSectionHeights
  })
  const { ref, inViewport } = useDiffSectionVisibility()
  const drawer = useCombinedDiffSectionSelection(
    diffEditorRef,
    mountedDiffEditor,
    section,
    language,
    worktreeId,
    {
      fileId: combinedDiffFileId,
      viewStateId,
      toggleSideBySide,
      runtimeEnvironmentId: noteSource.runtimeEnvironmentId,
      isLargeDiffLimited,
      sideBySide,
      visible: isSurfaceVisible && inViewport
    }
  )

  const handleMount: DiffOnMount = (editor, _monaco) => {
    diffEditorRef.current = editor
    lineNumberOptionsSubRef.current?.dispose()
    lineNumberOptionsSubRef.current = applyDiffEditorLineNumberOptions(editor, sideBySide)
    const modified = editor.getModifiedEditor()
    const disposeHeightObserver = attachDiffSectionHeightObserver(
      editor,
      modified,
      index,
      setSectionHeights
    )

    setMountedDiffEditor(editor)
    setModifiedEditor(modified)
    // Monaco disposes inner editors on unmount; clear state so decorators and drafts cannot retain a disposed instance.
    modified.onDidDispose(() => {
      disposeHeightObserver()
      lineNumberOptionsSubRef.current?.dispose()
      lineNumberOptionsSubRef.current = null
      diffEditorRef.current = null
      if (modifiedEditorsRef.current.get(index) === modified) {
        modifiedEditorsRef.current.delete(index)
      }
      setMountedDiffEditor(null)
      setModifiedEditor(null)
      disposeDiffModels()
    })

    if (!isEditable) {
      return
    }

    modifiedEditorsRef.current.set(index, modified)
    attachDiffSectionEditableBindings(editor, modified, index, setSections, () =>
      saveSectionAndNotifyLsp()
    )
  }

  useEffect(() => {
    loadSection(index)
  }, [index, loadSection])
  const sectionPreviewTarget = previewTarget?.(section) ?? null

  return (
    <div ref={ref} className="border-b border-border">
      <DiffSectionHeader
        path={section.path}
        dirty={section.dirty}
        collapsed={section.collapsed}
        added={lineStats?.added ?? section.added ?? 0}
        removed={lineStats?.removed ?? section.removed ?? 0}
        onToggle={() => toggleSection(index)}
        onOpenSection={(event) => {
          event.stopPropagation()
          openSection(index)
        }}
        openSectionTitle={openSectionTitle}
        preview={
          onOpenPreview && sectionPreviewTarget
            ? { target: sectionPreviewTarget, onOpen: () => onOpenPreview(section, index) }
            : undefined
        }
        trailingContent={
          <>
            {drawer && <InlineChatSectionDrawer {...drawer} triggerDensity="section" />}
            {renderHeaderTrailingContent?.(section, index)}
          </>
        }
      />

      {section.saveConflict && (
        <DiffSectionSaveConflictBar
          onReload={() => retrySection(index)}
          onOverwrite={() => void saveSectionAndNotifyLsp('overwrite')}
        />
      )}
      <Collapse open={!section.collapsed}>
        <DiffSectionBody
          key={sectionModelPaths.modifiedModelPath}
          section={section}
          index={index}
          sectionBodyHeight={sectionBodyHeight}
          useIntrinsicImageHeight={useIntrinsicImageHeight}
          isBranchMode={isBranchMode}
          sideBySide={sideBySide}
          isDark={isDark}
          language={language}
          modelPaths={sectionModelPaths}
          filePath={resolvedFilePath}
          originalFilePath={resolvedOriginalFilePath}
          worktreeId={worktreeId}
          workspaceRootPath={workspaceRootPath}
          noteSource={noteSource}
          isSurfaceVisible={isSurfaceVisible}
          isEditable={isEditable}
          typography={diffTypography}
          diffWordWrap={diffWordWrap}
          diffShowWhitespace={diffShowWhitespace}
          onRetrySection={retrySection}
          onLoadDeferredSection={loadDeferredSection ?? loadSection}
          onSaveLimitedDiff={() => void saveSectionAndNotifyLsp()}
          lspSaveBridgeRef={lspSaveBridgeRef}
          onMount={handleMount}
        />
      </Collapse>
    </div>
  )
})
