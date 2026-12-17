import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'
import { fileRepositoryHead } from '../editor/agent-selection/inline-chat-view-target-derivation'
import type { GitStatusEntry } from '../../../../shared/git/status/git-status-types'
import type { InlineChatViewTarget } from '../../../../shared/inline-chat/inline-chat-types'
import type {
  DiffContent,
  FileContent
} from '@/components/editor/loading/editor-panel-content-types'
import type { MarkdownRenderState } from '@/components/editor/markdown/render-mode/markdown-render-mode'
import {
  resolveDiffContentTargetFreshness,
  resolveFileContentTargetFreshness
} from '@/components/editor/diff/monaco-view/diff-viewer-inline-chat-state'
import { isOpenFileEligibleForInlineChat } from '@/components/editor/agent-selection/inline-chat-open-file-policy'
import {
  resolveInlineChatSelectionEligibility,
  type InlineChatEligibilityStoreState
} from '@/components/editor/agent-selection/inline-chat-selection-eligibility'
import type { MarkdownViewMode, OpenFile } from '@/store/slices/editor/types/open-file'
import type { InlineChatSurfaceKind } from '@/store/slices/inline-chat/inline-chat-store-types'
import {
  buildNonDiffContentTargetFreshness,
  resolveDrawerPrimarySurfaceKind,
  resolveDrawerTargetBaselines,
  type InlineChatDrawerBaselineKeyCache
} from './inline-chat-drawer-baseline-cache'
import {
  resolveEffectiveDrawerDiffLimitState,
  type InlineChatDrawerDraftLimitCache
} from './inline-chat-drawer-diff-limit'
import type { InlineChatDiffSide, RenderedDiffLimitState } from './inline-chat-diff-limit-registry'
import { resolveEditorPanelInlineChatRenamePaths } from './inline-chat-drawer-rename-paths'

export { pickPreferredInlineChatThreadForAnchor } from './inline-chat-reveal-contract'
export type { InlineChatDrawerBaselineKeyCache, InlineChatDrawerDraftLimitCache }

export type EditorPanelInlineChatDrawerTargetInput = {
  readonly state: InlineChatEligibilityStoreState
  readonly activeFile: OpenFile
  readonly gitStatusEntries: readonly GitStatusEntry[] | undefined
  readonly isSingleDiff: boolean
  readonly isDiffSurface: boolean
  readonly isChangesMode: boolean
  readonly isMarkdown: boolean
  readonly mdViewMode?: MarkdownViewMode
  readonly markdownRenderMode?: MarkdownRenderState['renderMode'] | null
  readonly sideBySide: boolean
  readonly hasCustomEditor?: boolean
  readonly fileContent?: FileContent
  readonly diffContent?: DiffContent
  readonly baselineCache?: InlineChatDrawerBaselineKeyCache
  readonly draftLimitCache?: InlineChatDrawerDraftLimitCache
  readonly allowDeferredDraftLimitScan?: boolean
  readonly settledDraftLimitScanText?: string
  readonly viewerDiffLimitState?: RenderedDiffLimitState | null
}

export type ResolvedEditorPanelInlineChatDrawerTarget = {
  readonly fileRepoHeadSha?: string
  readonly hostId: ExecutionHostId
  readonly worktree: string
  readonly worktreeId: string
  readonly fileId: string
  readonly absoluteFilePath: string
  readonly filePath: string
  readonly originalFilePath: string | null
  readonly workingTreeOldPath: string | null
  readonly originalWorkingTreeOldPath: string | null
  readonly primaryViewTarget: InlineChatViewTarget
  readonly originalViewTarget: InlineChatViewTarget | null
  readonly primarySurfaceKind: InlineChatSurfaceKind
  readonly originalSurfaceKind: InlineChatSurfaceKind
  readonly baselineText: string | null
  readonly liveText: string | undefined
  readonly primaryBaselineKey: string | null
  readonly originalBaselineKey: string | null
  readonly primaryTargetStale: boolean
  readonly originalTargetStale: boolean
  readonly primaryTargetLoadFailed: boolean
  readonly originalTargetLoadFailed: boolean
  readonly primaryAwaitingInitialBody: boolean
  readonly isUnifiedDiff: boolean
  readonly isLargeDiffLimited: boolean
  readonly isDiffLimitUnknown: boolean
  readonly deferDiffLimitHostGuard: boolean
  readonly pendingDraftLimitText: string | null
  readonly canReanchor: boolean
  readonly canDelete: boolean
}

/**
 * Derive host-qualified drawer targets for `EditorPanelHeader` using T3.3a's exact eligibility
 * and ownership guards. Returns `null` for excluded, unsupported, ambiguous, or binary views.
 */
export function resolveEditorPanelInlineChatDrawerTarget(
  input: EditorPanelInlineChatDrawerTargetInput
): ResolvedEditorPanelInlineChatDrawerTarget | null {
  const {
    state,
    activeFile,
    gitStatusEntries,
    isSingleDiff,
    isDiffSurface,
    isChangesMode,
    isMarkdown,
    mdViewMode,
    markdownRenderMode,
    sideBySide,
    hasCustomEditor = false,
    fileContent,
    diffContent
  } = input

  if (!isOpenFileEligibleForInlineChat(activeFile)) {
    return null
  }
  if (activeFile.mode === 'diff' && !isSingleDiff) {
    return null
  }
  if (
    (activeFile.mode === 'edit' || activeFile.mode === 'markdown-preview') &&
    (fileContent?.isBinary === true || fileContent?.csvPreview !== undefined)
  ) {
    return null
  }
  if (isDiffSurface && diffContent?.kind === 'binary' && diffContent.tooLarge !== true) {
    return null
  }

  const initialSurfaceKind = resolveDrawerPrimarySurfaceKind({
    activeFile,
    isDiffSurface,
    isMarkdown,
    mdViewMode,
    markdownRenderMode,
    isLargeDiffLimited:
      isDiffSurface &&
      ((diffContent?.kind === 'text' && diffContent.largeDiffRenderLimit?.limited === true) ||
        (diffContent?.kind === 'binary' && diffContent.tooLarge === true))
  })
  const initialDualSideDiff = isDiffSurface && initialSurfaceKind !== 'markdown-preview'
  const primarySide: InlineChatDiffSide | undefined = initialDualSideDiff ? 'modified' : undefined

  const sharedContext = {
    openFile: activeFile,
    fileRepoHeadSha: isDiffSurface
      ? fileRepositoryHead(diffContent, activeFile.relativePath)
      : undefined,
    fileId: activeFile.id,
    runtimeEnvironmentId: activeFile.runtimeEnvironmentId
  }
  const primaryEligibility = resolveInlineChatSelectionEligibility({
    state,
    relativePath: activeFile.relativePath,
    worktreeId: activeFile.worktreeId,
    side: primarySide,
    defaultSurfaceKind: initialSurfaceKind,
    context: {
      ...sharedContext,
      sourceFileId: activeFile.markdownPreviewSourceFileId,
      surfaceKind: initialSurfaceKind
    }
  })
  if (!primaryEligibility) {
    return null
  }

  const diffLimit = resolveEffectiveDrawerDiffLimitState({
    isDiffSurface,
    isChangesMode,
    activeFile,
    diffContent,
    fileContent,
    liveText: primaryEligibility.liveText,
    draftLimitCache: input.draftLimitCache,
    allowDeferredDraftScan: input.allowDeferredDraftLimitScan === true,
    settledDraftScanText: input.settledDraftLimitScanText,
    viewerDiffLimitState: input.viewerDiffLimitState ?? null
  })
  const isLargeDiffLimited = diffLimit.state === 'limited'
  const isDiffLimitUnknown = diffLimit.state === 'unknown'

  const primarySurfaceKind = resolveDrawerPrimarySurfaceKind({
    activeFile,
    isDiffSurface,
    isMarkdown,
    mdViewMode,
    markdownRenderMode,
    isLargeDiffLimited
  })
  const isDualSideDiff = isDiffSurface && primarySurfaceKind !== 'markdown-preview'

  const filePath = primaryEligibility.filePath
  const renamePaths = resolveEditorPanelInlineChatRenamePaths({
    state,
    activeFile,
    gitStatusEntries,
    hostId: primaryEligibility.hostId,
    worktreeId: primaryEligibility.worktreeId,
    filePath,
    primaryViewTarget: primaryEligibility.viewTarget,
    isChangesMode
  })

  const originalViewTarget = isDualSideDiff
    ? (resolveInlineChatSelectionEligibility({
        state,
        relativePath:
          activeFile.mode === 'diff' ? (renamePaths.originalFilePath ?? filePath) : filePath,
        worktreeId: activeFile.worktreeId,
        side: 'original',
        defaultSurfaceKind: 'monaco-diff-original',
        context: { ...sharedContext, surfaceKind: 'monaco-diff-original' }
      })?.viewTarget ?? null)
    : null

  const fileFreshness = !isDiffSurface
    ? resolveFileContentTargetFreshness({
        state,
        openFile: activeFile,
        fileContent,
        staleLiveDraft: primaryEligibility.liveText,
        draftLimitCache: input.draftLimitCache?.utf8LimitCache
      })
    : null
  const fileContentLoadFailed =
    typeof fileContent?.loadError === 'string' && fileContent.loadError.length > 0
  const diffFreshness = isDiffSurface
    ? resolveDiffContentTargetFreshness({
        state,
        openFile: activeFile,
        diffContent,
        fileContent,
        isChangesMode,
        hasEditBuffer: primaryEligibility.liveText !== undefined,
        staleLiveDraft: primaryEligibility.liveText,
        draftLimitCache: input.draftLimitCache?.utf8LimitCache
      })
    : buildNonDiffContentTargetFreshness(fileFreshness)

  const trustedFileContent =
    fileContent && !fileContentLoadFailed && fileContent.isStale !== true ? fileContent : undefined
  const trustedDiffContent =
    diffContent && diffContent.kind === 'text' && !diffFreshness.loadFailed
      ? diffContent
      : undefined

  const { baselineText, liveText, primaryBaselineKey, originalBaselineKey } =
    resolveDrawerTargetBaselines({
      activeFile,
      isChangesMode,
      primaryViewTarget: primaryEligibility.viewTarget,
      originalViewTarget,
      primaryLiveText: primaryEligibility.liveText,
      trustedFileContent,
      trustedDiffContent,
      modifiedBaselineTrusted: diffFreshness.modifiedBaselineTrusted,
      chosenModifiedBaselineText: diffFreshness.chosenModifiedBaselineText,
      originalStale: diffFreshness.originalStale,
      baselineCache: input.baselineCache
    })

  const primaryTargetLoadFailed = isDiffSurface
    ? diffFreshness.loadFailed || (isChangesMode && fileContentLoadFailed)
    : (fileFreshness?.loadFailed ?? fileContentLoadFailed)
  const originalTargetLoadFailed = isDiffSurface
    ? diffFreshness.loadFailed || (isChangesMode && fileContentLoadFailed)
    : false
  const primaryTargetStale = isDiffSurface
    ? diffFreshness.modifiedStale
    : (fileFreshness?.stale ?? false)
  const isWritablePrimary =
    primaryEligibility.viewTarget.kind === 'working-tree' ||
    primaryEligibility.viewTarget.kind === 'folder'
  const primaryAwaitingInitialBody =
    (!isDiffSurface && isWritablePrimary && !fileContent && !fileContentLoadFailed) ||
    (isChangesMode && !fileContent && !isLargeDiffLimited && !primaryTargetLoadFailed)

  const isUnifiedDiff = isDualSideDiff && !sideBySide
  const mutationsBlocked =
    isLargeDiffLimited ||
    isDiffLimitUnknown ||
    primaryTargetLoadFailed ||
    primaryAwaitingInitialBody
  const canReanchor = !mutationsBlocked && activeFile.readOnly !== true && !hasCustomEditor
  const canDelete = !mutationsBlocked

  return {
    hostId: primaryEligibility.hostId,
    fileRepoHeadSha: sharedContext.fileRepoHeadSha,
    worktree: primaryEligibility.worktree,
    worktreeId: primaryEligibility.worktreeId,
    fileId: activeFile.id,
    absoluteFilePath: activeFile.filePath,
    filePath,
    originalFilePath: renamePaths.originalFilePath,
    workingTreeOldPath: renamePaths.workingTreeOldPath,
    originalWorkingTreeOldPath: renamePaths.originalWorkingTreeOldPath,
    primaryViewTarget: primaryEligibility.viewTarget,
    originalViewTarget,
    primarySurfaceKind,
    originalSurfaceKind: 'monaco-diff-original',
    baselineText,
    liveText,
    primaryBaselineKey,
    originalBaselineKey,
    primaryTargetStale,
    originalTargetStale: diffFreshness.originalStale,
    primaryTargetLoadFailed,
    originalTargetLoadFailed,
    primaryAwaitingInitialBody,
    isUnifiedDiff,
    isLargeDiffLimited,
    isDiffLimitUnknown,
    deferDiffLimitHostGuard: diffLimit.deferHostGuard,
    pendingDraftLimitText: diffLimit.pendingDraftText,
    canReanchor,
    canDelete
  }
}
