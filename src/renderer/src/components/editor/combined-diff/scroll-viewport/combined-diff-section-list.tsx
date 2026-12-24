import { lazyWorktreeHostFoldsUnicodeSpellings } from '@/runtime/hosts/platform/worktree-host-folds-unicode-spellings'
import { countPathSpellings } from '../../../../../../shared/git/status/git-path-decoration'
import { combinedDiffViewportAttributes, combinedDiffRowAttributes } from './combined-diff-viewport'
import type React from 'react'
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Virtualizer } from '@tanstack/react-virtual'
import { joinGitFilePath } from '@/lib/path'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { DiffComment } from '../../../../../../shared/file-review/diff-comment-types'
import type { DiffCommentOwner } from '@/store/slices/diff-comments/diff-comment-owner'
import { DiffSectionItem } from '../../diff/sections/DiffSectionItem'
import {
  CombinedDiffRevealContext,
  type DiffSectionItemProps
} from '../../diff/sections/diff-section-item-props'
import type {
  InlineChatRevealAnchorRequest,
  InlineChatRevealAnchorOutcome
} from '@/components/inline-chat/reveal-contract'
import { registerInlineChatSurface } from '@/components/inline-chat/surface-registry'
import { DiffNotesSendMenu } from '../../diff/review/DiffNotesSendMenu'
import { diffSectionPreviewTarget } from '../../diff/sections/diff-section-preview'
import { isEditableDiffSection, type DiffSection } from '../../diff/sections/diff-section-types'
import { useTranslate } from '@/i18n/use-translate'
import { useOpenFileNewModelLineEnding } from '../../model-lifetime/buffer-text/editor-new-model-line-ending'

const unavailable = { handled: false, reason: 'unavailable' } as const

export function useSectionNavigation(
  sections: readonly DiffSection[],
  virtualizer: Pick<Virtualizer<HTMLDivElement, Element>, 'scrollToIndex'>,
  toggleSection: (index: number) => void,
  visible: boolean,
  fileId: string,
  viewStateId: string
) {
  const active = useRef<{
    request: InlineChatRevealAnchorRequest
    resolve: (outcome: InlineChatRevealAnchorOutcome) => void
    generation?: number
    positioned?: boolean
  } | null>(null)
  const [pending, setPending] = useState<InlineChatRevealAnchorRequest | null>(null)
  const finish = useCallback(
    (request: InlineChatRevealAnchorRequest, outcome: InlineChatRevealAnchorOutcome) => {
      if (active.current?.request === request) {
        active.current.resolve(outcome)
        active.current = null
        // oxlint-disable-next-line react-doctor/no-adjust-state-on-prop-change -- Why: settles a hook-local reveal request; nothing mirrors props.
        setPending(null)
      }
    },
    []
  )
  const navigate = useCallback((request: InlineChatRevealAnchorRequest) => {
    active.current?.resolve(unavailable)
    return new Promise<InlineChatRevealAnchorOutcome>((resolve) => {
      active.current = { request, resolve }
      setPending(request)
    })
  }, [])
  useLayoutEffect(() => {
    if (!visible) {
      return
    }
    return registerInlineChatSurface({
      fileId,
      viewStateId,
      side: null,
      surfaceKind: 'monaco-diff-modified',
      revealSection: navigate,
      hasLiveSelection: () => false,
      captureVerifiedSelection: () => null
    }).dispose
  }, [fileId, viewStateId, visible, navigate])
  useLayoutEffect(() => {
    const run = active.current
    if (!pending || !run || run.request !== pending) {
      return
    }
    const index = sections.findIndex((section) => section.key === pending.sectionKey)
    const section = sections[index]
    if (
      !visible ||
      !section ||
      pending.fileId !== fileId ||
      (pending.viewStateId && pending.viewStateId !== viewStateId) ||
      (run.positioned && run.generation !== section.contentGeneration) ||
      section.error ||
      section.largeDiffRenderLimit?.limited ||
      section.diffResult?.kind === 'binary' ||
      section.loadOnDemand
    ) {
      finish(pending, unavailable)
      return
    }
    if (run.positioned) {
      return
    }
    run.generation = section.contentGeneration
    run.positioned = true
    if (section.collapsed) {
      toggleSection(index)
    }
    virtualizer.scrollToIndex(index, { align: 'start' })
  }, [fileId, viewStateId, finish, pending, sections, toggleSection, virtualizer, visible])
  useLayoutEffect(() => {
    if (!pending) {
      return
    }
    const timeout = window.setTimeout(() => finish(pending, unavailable), 15000)
    return () => window.clearTimeout(timeout)
  }, [finish, pending])
  useLayoutEffect(() => () => active.current?.resolve(unavailable), [])
  return useMemo(() => ({ navigate, pending, finish }), [finish, navigate, pending])
}

export function CombinedDiffSectionList({
  viewStateId,
  toggleSideBySide,
  activeGroupId,
  canOpenWorkspaceFileBrowserForPath,
  commentOwner,
  diffCommentsForWorktree,
  file,
  handleSectionSaveRef,
  isAllMode,
  isBranchMode,
  isCommitMode,
  isDark,
  isSurfaceVisible = true,
  loadSection,
  loadDeferredSection,
  markDirectScrollInput,
  modifiedEditorsRef,
  onScrollbarPointerDown,
  openSection,
  openSectionPreview,
  retrySection,
  scrollbarTrackRef,
  scrollbarThumbRef,
  sectionHeights,
  sections,
  setScrollContainerRef,
  setSectionHeights,
  setSections,
  sideBySide,
  skippedConflictNotice,
  toggleSection,
  virtualizer
}: {
  viewStateId: string
  toggleSideBySide: () => void
  activeGroupId: string | undefined
  canOpenWorkspaceFileBrowserForPath: (path: string) => boolean
  commentOwner: DiffCommentOwner | null
  diffCommentsForWorktree: DiffComment[]
  file: OpenFile
  handleSectionSaveRef: DiffSectionItemProps['handleSectionSaveRef']
  isAllMode: boolean
  isBranchMode: boolean
  isCommitMode: boolean
  isDark: boolean
  isSurfaceVisible?: boolean
  loadSection: (index: number) => void
  loadDeferredSection: (index: number) => void
  markDirectScrollInput: () => void
  modifiedEditorsRef: DiffSectionItemProps['modifiedEditorsRef']
  onScrollbarPointerDown: (event: React.PointerEvent<HTMLDivElement>) => void
  openSection: (index: number) => void
  openSectionPreview: (section: DiffSection) => void
  retrySection: (index: number) => void
  scrollbarTrackRef: React.RefObject<HTMLDivElement | null>
  scrollbarThumbRef: React.RefObject<HTMLDivElement | null>
  sectionHeights: Record<number, number>
  sections: DiffSection[]
  setScrollContainerRef: (node: HTMLDivElement | null) => void
  setSectionHeights: React.Dispatch<React.SetStateAction<Record<number, number>>>
  setSections: React.Dispatch<React.SetStateAction<DiffSection[]>>
  sideBySide: boolean
  skippedConflictNotice: React.ReactNode
  toggleSection: (index: number) => void
  virtualizer: Virtualizer<HTMLDivElement, Element>
}): React.JSX.Element {
  const t = useTranslate()
  const navigation = useSectionNavigation(
    sections,
    virtualizer,
    toggleSection,
    isSurfaceVisible,
    file.id,
    viewStateId
  )
  const hasEditableSection = useMemo(() => sections.some(isEditableDiffSection), [sections])
  const newModelLineEnding = useOpenFileNewModelLineEnding(hasEditableSection ? file.id : undefined)
  // Index comments once by file instead of rescanning all worktree comments per visible row.
  const getCommentCount = useMemo(
    () =>
      countPathSpellings(
        diffCommentsForWorktree.map((comment) => comment.filePath),
        lazyWorktreeHostFoldsUnicodeSpellings(file.worktreeId)
      ),
    [diffCommentsForWorktree, file.worktreeId]
  )
  const previewTarget = useCallback(
    (section: DiffSection) =>
      diffSectionPreviewTarget({
        path: section.path,
        status: section.status,
        isCommitSurface: isCommitMode,
        canOpenWorkspaceFileBrowser: canOpenWorkspaceFileBrowserForPath(
          joinGitFilePath(file.filePath, section.path)
        )
      }),
    [canOpenWorkspaceFileBrowserForPath, file.filePath, isCommitMode]
  )
  const renderHeaderTrailingContent = useCallback(
    (section: DiffSection) => {
      const fileNoteCount = getCommentCount(section.path)
      return fileNoteCount > 0 ? (
        <DiffNotesSendMenu
          owner={commentOwner}
          worktreeId={file.worktreeId}
          groupId={activeGroupId ?? file.worktreeId}
          comments={diffCommentsForWorktree}
          filePath={section.path}
          showFileScope
          modeScopeId={viewStateId}
          triggerClassName="p-0.5 can-hover:opacity-0 group-hover:opacity-100"
        />
      ) : null
    },
    [
      activeGroupId,
      commentOwner,
      diffCommentsForWorktree,
      file.worktreeId,
      getCommentCount,
      viewStateId
    ]
  )

  return (
    <div className="relative min-w-0 flex-1">
      <div
        {...combinedDiffViewportAttributes}
        ref={setScrollContainerRef}
        className="combined-diff-scroll-container h-full overflow-auto pr-5 scrollbar-editor"
        onWheel={markDirectScrollInput}
        onTouchMove={markDirectScrollInput}
      >
        {skippedConflictNotice}
        <CombinedDiffRevealContext value={navigation}>
          <div className="relative w-full" style={{ height: `${virtualizer.getTotalSize()}px` }}>
            {virtualizer.getVirtualItems().map((virtualItem) => {
              const section = sections[virtualItem.index]
              if (!section) {
                return null
              }

              return (
                <div
                  key={virtualItem.key}
                  data-index={virtualItem.index}
                  {...combinedDiffRowAttributes}
                  data-combined-diff-section-key={section.key}
                  ref={virtualizer.measureElement}
                  className="absolute left-0 top-0 w-full"
                  // Position with top: transforms create containing blocks that make sticky headers jump.
                  style={{ top: `${virtualItem.start}px` }}
                >
                  <DiffSectionItem
                    section={section}
                    index={virtualItem.index}
                    isBranchMode={isBranchMode}
                    sideBySide={sideBySide}
                    isDark={isDark}
                    sectionHeight={sectionHeights[virtualItem.index]}
                    worktreeId={file.worktreeId}
                    workspaceRootPath={file.filePath}
                    combinedDiffFileId={file.id}
                    viewStateId={viewStateId}
                    toggleSideBySide={toggleSideBySide}
                    isSurfaceVisible={isSurfaceVisible}
                    noteSource={file}
                    newModelLineEnding={newModelLineEnding}
                    loadSection={loadSection}
                    loadDeferredSection={loadDeferredSection}
                    retrySection={retrySection}
                    toggleSection={toggleSection}
                    openSection={openSection}
                    openSectionTitle={
                      isAllMode || isBranchMode || isCommitMode
                        ? t('auto.components.editor.CombinedDiffViewer.openDiff', 'Open diff')
                        : t(
                            'auto.components.editor.CombinedDiffViewer.openInEditor',
                            'Open in editor'
                          )
                    }
                    onOpenPreview={openSectionPreview}
                    previewTarget={previewTarget}
                    setSectionHeights={setSectionHeights}
                    setSections={setSections}
                    modifiedEditorsRef={modifiedEditorsRef}
                    handleSectionSaveRef={handleSectionSaveRef}
                    renderHeaderTrailingContent={renderHeaderTrailingContent}
                  />
                </div>
              )
            })}
          </div>
        </CombinedDiffRevealContext>
      </div>
      <div
        ref={scrollbarTrackRef}
        aria-hidden="true"
        className="absolute inset-y-1 right-1 z-20 w-4 cursor-default rounded bg-muted/15 pl-1"
        style={{ display: 'none' }}
        onPointerDown={onScrollbarPointerDown}
      >
        <div
          ref={scrollbarThumbRef}
          data-combined-diff-scrollbar-thumb
          className="absolute left-1 right-0 rounded bg-muted-foreground/30"
        />
      </div>
    </div>
  )
}
