import { NO_RESOURCE_EVIDENCE } from '@/lib/workspace/ownership/workspace-copy-owner'
import { useDiffCommentView } from '../../../diff-comments/use-diff-comment-owner'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { DiffOnMount } from '@monaco-editor/react'
import type { editor as monacoEditor } from 'monaco-editor'
import { detectLanguage } from '../../../../../../shared/editor-language/editor-language-detect'
import { joinPath } from '@/lib/path'
import { useAppStore } from '@/store/index'
import { useEditorTypography } from '@/lib/editor/appearance/use-editor-typography'
import { useDiffCommentDecorator } from '../../../diff-comments/useDiffCommentDecorator'
import { applyDiffEditorLineNumberOptions } from '../monaco-view/diff-editor-line-number-options'
import { getDiffSectionMonacoModelPaths } from '../monaco-view/diff-monaco-model-disposal'
import { DiffSectionHeader } from './DiffSectionHeader'
import { isDiffComment } from '@/lib/source-control/review/comments/diff-comment-compat'
import {
  installEditorSaveShortcut,
  installMonacoEditorFindShortcut
} from '../../commands/editor-shortcuts'
import { DiffSectionBody } from './DiffSectionBody'
import { useDiffSectionLayoutMetrics } from './useDiffSectionLayoutMetrics'
import { getLiveDiffSectionRenderLimit } from './diff-section-live-render-limit'
import { useDiffSectionFallbackCleanup } from './useDiffSectionFallbackCleanup'
import { submitDiffSectionComment } from './diff-section-comment-submit'
import { useDiffSectionVisibility, type DiffSectionItemProps } from './diff-section-item-props'
import { InlineChatSectionDrawer } from '../../../inline-chat/InlineChatSectionDrawer'
import { useDiffSectionModelLifecycle } from './use-diff-section-model-lifecycle'
import { hasLayoutBox } from '@/lib/list-interaction/virtualized-hidden-row-measurement'
import { DiffSectionSaveConflictBar } from './DiffSectionSaveConflictBar'
import { useCombinedDiffSectionSelection } from './use-combined-diff-section-selection'
import * as contentSync from '../../model-lifetime/buffer-text/monaco-content-sync'

export function DiffSectionItem(props: DiffSectionItemProps): React.JSX.Element {
  const { section, index, isBranchMode, sideBySide, isDark, sectionHeight, worktreeId } = props
  const { combinedDiffFileId, viewStateId, toggleSideBySide, workspaceRootPath } = props
  const { isSurfaceVisible = true, noteSource = NO_RESOURCE_EVIDENCE } = props
  const { loadSection, loadDeferredSection, retrySection, toggleSection } = props
  const { openSection, openSectionTitle, onOpenPreview, previewTarget } = props
  const { renderHeaderTrailingContent, imageUploadAddress, onAddLineComment } = props
  const { addLineCommentLabel, addLineCommentPlaceholder, inlineComments } = props
  const { getCommentableLineNumbers, setSectionHeights, setSections } = props
  const { modifiedEditorsRef, handleSectionSaveRef } = props
  const diffTypography = useEditorTypography('diff')
  const diffWordWrap = useAppStore((s) => s.settings?.diffWordWrap)
  const diffShowWhitespace = useAppStore((s) => s.settings?.diffShowWhitespace)
  // One read: the stable notes array and the copy it belongs to; filter below so unrelated writes don't invalidate.
  const { owner: commentOwner, comments: allDiffComments } = useDiffCommentView(
    worktreeId,
    noteSource
  )
  const addDiffComment = useAppStore((s) => s.addDiffComment)
  const deleteDiffComment = useAppStore((s) => s.deleteDiffComment)
  const updateDiffComment = useAppStore((s) => s.updateDiffComment)
  const scrollToDiffCommentId = useAppStore((s) => s.scrollToDiffCommentId)
  const setScrollToDiffCommentId = useAppStore((s) => s.setScrollToDiffCommentId)
  const diffComments = useMemo(
    () => (allDiffComments ?? []).filter((c) => c.filePath === section.path && isDiffComment(c)),
    [allDiffComments, section.path]
  )
  const language = detectLanguage(section.path)
  const isEditable = section.area === 'unstaged'
  const resolvedFilePath = useMemo(
    () => (workspaceRootPath ? joinPath(workspaceRootPath, section.path) : section.path),
    [workspaceRootPath, section.path]
  )
  const resolvedOriginalFilePath = useMemo(
    () =>
      section.oldPath
        ? workspaceRootPath
          ? joinPath(workspaceRootPath, section.oldPath)
          : section.oldPath
        : resolvedFilePath,
    [resolvedFilePath, section.oldPath, workspaceRootPath]
  )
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

  const [mountedDiff, setMountedDiff] = useState<contentSync.MountedDiffEditorState | null>(null)
  const modifiedEditor = mountedDiff?.editor.getModifiedEditor() ?? null
  const diffEditorRef = useRef<monacoEditor.IStandaloneDiffEditor | null>(null)
  const pendingControlledModifiedRef = useRef<string | null>(null)
  const controlledModified = contentSync.useDiffControlledModified(
    mountedDiff,
    isEditable,
    section.modifiedContent,
    section.dirty,
    pendingControlledModifiedRef,
    sectionModelPaths.modifiedModelPath
  )
  const bodySection =
    controlledModified === section.modifiedContent
      ? section
      : { ...section, modifiedContent: controlledModified }
  const lineNumberOptionsSubRef = useRef<{ dispose: () => void } | null>(null)
  const notifyLspSaveRef = useRef<
    ((text?: string, options?: { isAsyncSnapshot?: boolean }) => void) | null
  >(null)
  const latestSaveContextRef = useRef({
    index,
    modifiedContent: section.modifiedContent,
    dirty: section.dirty
  })
  useLayoutEffect(() => {
    latestSaveContextRef.current = {
      index,
      modifiedContent: section.modifiedContent,
      dirty: section.dirty
    }
  }, [index, section.modifiedContent, section.dirty])
  const saveSectionAndNotifyLsp = useCallback(
    async (mode?: 'overwrite'): Promise<void> => {
      const { index: curIndex, modifiedContent } = latestSaveContextRef.current
      const savedSnapshot = diffEditorRef.current?.getModifiedEditor().getValue() ?? modifiedContent
      const saved = await handleSectionSaveRef.current(curIndex, mode)
      if (saved !== false) {
        notifyLspSaveRef.current?.(savedSnapshot, { isAsyncSnapshot: true })
      }
    },
    [handleSectionSaveRef]
  )
  const hasLineCommentAction = Boolean(worktreeId || onAddLineComment)

  const { disposeDiffModels, setSectionRootNode } = useDiffSectionModelLifecycle({
    modelPaths: sectionModelPaths,
    collapsed: section.collapsed
  })
  const { lineStats, sectionBodyHeight, useIntrinsicImageHeight, isLargeDiffLimited } =
    useDiffSectionLayoutMetrics({ section, sectionHeight })

  // Forward only this section’s scroll target to avoid waking unrelated decorators.
  const pendingScrollForThisSection = useMemo(
    () =>
      scrollToDiffCommentId && diffComments.some((c) => c.id === scrollToDiffCommentId)
        ? scrollToDiffCommentId
        : null,
    [scrollToDiffCommentId, diffComments]
  )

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

  useDiffSectionFallbackCleanup({ disposeDiffModels, index, isLargeDiffLimited, setSectionHeights })
  const { ref, inViewport } = useDiffSectionVisibility(setSectionRootNode)
  const drawer = useCombinedDiffSectionSelection(
    diffEditorRef,
    mountedDiff?.editor ?? null,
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

    // Wait for Monaco’s hidden-region layout; earlier full-file measurements make virtualized rows jump on remount.
    let diffLayoutReady = false
    let pendingHeightFrame: number | null = null
    const updateHeight = (): void => {
      // Zero-width side-by-side editors fall back to inline and report an incorrect taller height.
      if (!hasLayoutBox(editor.getContainerDomNode())) {
        return
      }
      const contentHeight = editor.getModifiedEditor().getContentHeight()
      setSectionHeights((prev) => {
        if (prev[index] === contentHeight) {
          return prev
        }
        return { ...prev, [index]: contentHeight }
      })
    }
    const requestHeightUpdate = (): void => {
      if (pendingHeightFrame !== null) {
        return
      }
      pendingHeightFrame = window.requestAnimationFrame(() => {
        pendingHeightFrame = null
        updateHeight()
      })
    }
    const markDiffLayoutReady = (): void => {
      diffLayoutReady = true
      requestHeightUpdate()
    }
    const contentSizeSub = modified.onDidContentSizeChange(() => {
      if (diffLayoutReady) {
        requestHeightUpdate()
      }
    })
    const diffUpdateSub = editor.onDidUpdateDiff(markDiffLayoutReady)
    if (editor.getLineChanges() !== null) {
      markDiffLayoutReady()
    }

    const { modifiedContent: modText, dirty: modDraft } = latestSaveContextRef.current
    setMountedDiff(contentSync.createMountedDiffState(editor, modText, modDraft))
    // Monaco disposes inner editors on unmount; clear state so decorators and drafts cannot retain a disposed instance.
    modified.onDidDispose(() => {
      contentSizeSub.dispose()
      diffUpdateSub.dispose()
      if (pendingHeightFrame !== null) {
        window.cancelAnimationFrame(pendingHeightFrame)
        pendingHeightFrame = null
      }
      lineNumberOptionsSubRef.current?.dispose()
      lineNumberOptionsSubRef.current = null
      diffEditorRef.current = null
      pendingControlledModifiedRef.current = null
      if (modifiedEditorsRef.current.get(index) === modified) {
        modifiedEditorsRef.current.delete(index)
      }
      setMountedDiff(null)
    })

    if (!isEditable) {
      return
    }

    modifiedEditorsRef.current.set(index, modified)
    const original = editor.getOriginalEditor()
    const cleanupSaveShortcut = installEditorSaveShortcut(modified.getContainerDomNode(), () =>
      saveSectionAndNotifyLsp()
    )
    const cleanupOriginalFindShortcut = installMonacoEditorFindShortcut(original)
    const cleanupModifiedFindShortcut = installMonacoEditorFindShortcut(modified)
    const disposeModelSync = contentSync.bindEditableDiffModifiedModelSync({
      modifiedEditor: modified,
      getTarget: () => ({
        modifiedContent: latestSaveContextRef.current.modifiedContent,
        isDraft: latestSaveContextRef.current.dirty
      }),
      pendingRef: pendingControlledModifiedRef,
      syncOnMount: true,
      onUserContentChange: (current) => {
        setSections((prev) => {
          let changed = false
          const next = prev.map((s, i) => {
            if (i !== index) {
              return s
            }

            const savedModifiedContent =
              s.diffResult?.kind === 'text' ? s.diffResult.modifiedContent : s.modifiedContent
            const dirty = current !== savedModifiedContent
            if (s.modifiedContent === current && s.dirty === dirty) {
              return s
            }

            changed = true
            // Virtualized rows unmount offscreen; retain drafts in section state beyond Monaco’s lifetime.
            return {
              ...s,
              modifiedContent: current,
              dirty,
              largeDiffRenderLimit: getLiveDiffSectionRenderLimit({
                section: s,
                modifiedEditor: modified,
                modifiedContent: current
              })
            }
          })
          return changed ? next : prev
        })
      }
    })
    modified.onDidDispose(() => {
      // Dispose shortcut bridges and model subscriptions with their owning diff instance.
      cleanupSaveShortcut()
      cleanupOriginalFindShortcut()
      cleanupModifiedFindShortcut()
      disposeModelSync()
    })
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
      {!section.collapsed && (
        <DiffSectionBody
          section={bodySection}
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
          notifyLspSaveRef={notifyLspSaveRef}
          onMount={handleMount}
        />
      )}
    </div>
  )
}
