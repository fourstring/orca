import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { editor } from 'monaco-editor'
import {
  getLargeDiffRenderLimit,
  type LargeDiffRenderLimit
} from '../../../../../../shared/source-control/diff/large-diff-render-limit'
import type { InlineChatEligibilityStoreState } from '@/components/editor/agent-selection/inline-chat-selection-eligibility'
import type {
  DiffContent,
  FileContent
} from '@/components/editor/loading/editor-panel-content-types'
import {
  publishRenderedDiffLimit,
  unpublishRenderedDiffLimit
} from '@/components/inline-chat/inline-chat-diff-limit-registry'
import { useAppStore } from '@/store/index'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import {
  selectDetectedWorktreesByRepo,
  selectFolderWorkspaces,
  selectWorktreesByRepo
} from '@/store/workspaces/catalog/workspace-record-fields'
import {
  buildDiffViewerInlineChatSelectionMeta,
  isStaleLiveDraftWithinByteLimit,
  readEffectiveDraftTextForOpenFile,
  resolveFileContentTargetFreshness,
  type DiffContentTargetFreshness,
  type FileContentTargetFreshness,
  type StaleDraftByteLimitCache
} from './diff-viewer-props'
import {
  readHostVerifiedHeadShaForOpenFile,
  resolveChangesModeModifiedSource,
  resolveDiffContentTargetFreshness,
  type ChangesModeModifiedSource
} from './diff-viewer-target-freshness'

export {
  buildDiffViewerInlineChatSelectionMeta,
  isStaleLiveDraftWithinByteLimit,
  readEffectiveDraftTextForOpenFile,
  readHostVerifiedHeadShaForOpenFile,
  resolveChangesModeModifiedSource,
  resolveDiffContentTargetFreshness,
  resolveFileContentTargetFreshness,
  type ChangesModeModifiedSource,
  type DiffContentTargetFreshness,
  type FileContentTargetFreshness,
  type StaleDraftByteLimitCache
}

function getDiffEditorRoot(diffEditor: editor.IStandaloneDiffEditor): HTMLElement | null {
  const container =
    typeof diffEditor.getContainerDomNode === 'function' ? diffEditor.getContainerDomNode() : null
  if (!container) {
    return null
  }
  return container.classList.contains('monaco-diff-editor')
    ? container
    : container.querySelector('.monaco-diff-editor')
}

function readEffectiveSideBySideFromDiffEditor(
  diffEditor: editor.IStandaloneDiffEditor,
  requestedSideBySide: boolean
): boolean {
  if (!requestedSideBySide) {
    return false
  }
  const root = getDiffEditorRoot(diffEditor)
  if (root) {
    return root.classList.contains('side-by-side')
  }
  const originalEditor = diffEditor.getOriginalEditor()
  if (typeof originalEditor.getLayoutInfo === 'function') {
    const layoutInfo = originalEditor.getLayoutInfo()
    if (layoutInfo && typeof layoutInfo.width === 'number') {
      return layoutInfo.width > 0
    }
  }
  return requestedSideBySide
}

/** Track Monaco DiffEditor's rendered layout (including automatic narrow-width inline collapse). */
export function useDiffEditorEffectiveSideBySide(
  diffEditorRef: RefObject<editor.IStandaloneDiffEditor | null>,
  mountedDiffEditor: editor.IStandaloneDiffEditor | null,
  requestedSideBySide: boolean
): boolean {
  const [observed, setObserved] = useState<{
    readonly editor: editor.IStandaloneDiffEditor | null
    readonly requested: boolean
    readonly effective: boolean
  }>({ editor: null, requested: requestedSideBySide, effective: requestedSideBySide })

  useEffect(() => {
    const diffEditor = mountedDiffEditor ? diffEditorRef.current : null
    if (!diffEditor) {
      return undefined
    }
    const sync = (): void => {
      const next = readEffectiveSideBySideFromDiffEditor(diffEditor, requestedSideBySide)
      setObserved((prev) =>
        prev.editor === diffEditor &&
        prev.requested === requestedSideBySide &&
        prev.effective === next
          ? prev
          : { editor: diffEditor, requested: requestedSideBySide, effective: next }
      )
    }

    sync()
    const origSub = diffEditor.getOriginalEditor().onDidLayoutChange(sync)
    const modSub = diffEditor.getModifiedEditor().onDidLayoutChange(sync)
    const root = getDiffEditorRoot(diffEditor)
    let observer: MutationObserver | null = null
    if (root && typeof MutationObserver !== 'undefined') {
      observer = new MutationObserver(sync)
      observer.observe(root, { attributes: true, attributeFilter: ['class'] })
    }
    return () => {
      origSub.dispose()
      modSub.dispose()
      observer?.disconnect()
    }
  }, [diffEditorRef, mountedDiffEditor, requestedSideBySide])

  if (!requestedSideBySide) {
    return false
  }
  return mountedDiffEditor &&
    observed.editor === mountedDiffEditor &&
    observed.requested === requestedSideBySide
    ? observed.effective
    : requestedSideBySide
}

const EMPTY_DRAFT_STORE_STATE: Pick<
  InlineChatEligibilityStoreState,
  'editorDrafts' | 'editorBufferIdOf' | 'editorBufferViews'
> = {}

const EMPTY_INLINE_CHAT_FILE_RESOLUTIONS: InlineChatEligibilityStoreState['inlineChatFileResolutions'] =
  {}

export function useDiffContentTargetFreshness(
  openFile: OpenFile,
  diffContent: DiffContent | undefined,
  options?: {
    readonly fileContent?: FileContent | undefined
    readonly isChangesMode?: boolean
    readonly hasEditBuffer?: boolean
  }
): DiffContentTargetFreshness {
  const [draftLimitCache] = useState<StaleDraftByteLimitCache>(() => ({}))
  const gitStatusHead = useAppStore((s) => s.gitStatusHeadByWorktree[openFile.worktreeId])
  const gitBranchSummary = useAppStore(
    (s) => s.gitBranchCompareSummaryByWorktree[openFile.worktreeId]
  )
  const repos = useAppStore((s) => s.repos)
  const worktreesByRepo = useAppStore(selectWorktreesByRepo)
  const detectedWorktreesByRepo = useAppStore(selectDetectedWorktreesByRepo)
  const folderWorkspaces = useAppStore(selectFolderWorkspaces)
  const projectGroups = useAppStore((s) => s.projectGroups)
  const runtimeEnvironments = useAppStore((s) => s.runtimeEnvironments)
  const runtimeEnvironmentCatalogHydrated = useAppStore((s) => s.runtimeEnvironmentCatalogHydrated)
  const removedRuntimeEnvironmentIds = useAppStore((s) => s.removedRuntimeEnvironmentIds)
  const openFiles = useAppStore((s) => s.openFiles)
  const activeFileId = useAppStore((s) => s.activeFileId)
  const getKnownWorktreeById = useAppStore((s) => s.getKnownWorktreeById)
  const inlineChatCapabilitiesByHost = useAppStore((s) => s.inlineChatCapabilitiesByHost)
  const trackLiveDraft =
    diffContent?.isStale === true ||
    options?.fileContent?.isStale === true ||
    options?.hasEditBuffer === true
  const staleLiveDraft = useAppStore((s) =>
    trackLiveDraft ? readEffectiveDraftTextForOpenFile(s, openFile) : undefined
  )
  const state: InlineChatEligibilityStoreState = {
    repos,
    worktreesByRepo,
    detectedWorktreesByRepo,
    folderWorkspaces,
    projectGroups,
    runtimeEnvironments,
    runtimeEnvironmentCatalogHydrated,
    removedRuntimeEnvironmentIds,
    openFiles,
    activeFileId,
    getKnownWorktreeById,
    inlineChatCapabilitiesByHost,
    inlineChatFileResolutions: EMPTY_INLINE_CHAT_FILE_RESOLUTIONS,
    gitStatusHeadByWorktree:
      gitStatusHead !== undefined ? { [openFile.worktreeId]: gitStatusHead } : {},
    gitBranchCompareSummaryByWorktree:
      gitBranchSummary !== undefined ? { [openFile.worktreeId]: gitBranchSummary } : {}
  }
  return resolveDiffContentTargetFreshness({
    state,
    openFile,
    diffContent,
    fileContent: options?.fileContent,
    isChangesMode: options?.isChangesMode,
    hasEditBuffer: options?.hasEditBuffer,
    staleLiveDraft,
    draftLimitCache
  })
}

export function useFileContentTargetFreshness(
  openFile: OpenFile,
  fileContent: FileContent | undefined
): FileContentTargetFreshness {
  const [draftLimitCache] = useState<StaleDraftByteLimitCache>(() => ({}))
  const staleLiveDraft = useAppStore((s) =>
    fileContent?.isStale === true ? readEffectiveDraftTextForOpenFile(s, openFile) : undefined
  )
  return resolveFileContentTargetFreshness({
    state: EMPTY_DRAFT_STORE_STATE,
    openFile,
    fileContent,
    staleLiveDraft,
    draftLimitCache
  })
}

export function useDiffViewerRenderLimit(
  fileId: string | undefined,
  viewStateId: string | null | undefined,
  largeDiffRenderLimit: LargeDiffRenderLimit | undefined,
  originalContent: string,
  modifiedContent: string
): LargeDiffRenderLimit {
  const renderLimit = useMemo(
    () => largeDiffRenderLimit ?? getLargeDiffRenderLimit({ originalContent, modifiedContent }),
    [largeDiffRenderLimit, originalContent, modifiedContent]
  )
  const tokenRef = useRef<symbol | null>(null)
  useLayoutEffect(() => {
    if (!fileId) {
      return
    }
    const token = tokenRef.current ?? Symbol('diff-render-limit')
    tokenRef.current = token
    publishRenderedDiffLimit(token, {
      fileId,
      viewStateId: viewStateId ?? null,
      originalContent,
      modifiedContent,
      limited: renderLimit.limited
    })
  }, [fileId, modifiedContent, originalContent, renderLimit.limited, viewStateId])
  useLayoutEffect(() => {
    if (!fileId) {
      return undefined
    }
    return () => {
      if (tokenRef.current) {
        unpublishRenderedDiffLimit(tokenRef.current, fileId)
      }
    }
  }, [fileId])
  return renderLimit
}

export function buildFileInlineChatProps(
  freshness: FileContentTargetFreshness,
  content: string
): {
  readonly inlineChatBaselineText: string | null
  readonly inlineChatDisabled: boolean
  readonly inlineChatRequireProvenLiveDraft: boolean
} {
  return {
    inlineChatBaselineText: freshness.baselineTrusted ? content : null,
    inlineChatDisabled: freshness.disabled,
    inlineChatRequireProvenLiveDraft: freshness.requiresProvenLiveDraft
  }
}
