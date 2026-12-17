import { useContext, useId, useMemo, type RefObject } from 'react'
import type { editor as monacoEditor } from 'monaco-editor'
import { useAppStore } from '@/store/index'
import { editorPlacementIndex } from '@/store/slices/editor/tabs/workspace-editor-files'
import {
  normalizeRelativePath,
  relativePathInsideRoot
} from '../../../../../../shared/file-access/cross-platform-path'
import {
  captureCombinedSectionSource,
  readCombinedSectionSource
} from '../../loading/editor-panel-content-types'
import { useInlineChatEligibilityStoreState } from '@/components/inline-chat/inline-chat-floating-workspace-path'
import { resolveMonacoInlineChatTarget } from '@/components/inline-chat/inline-chat-drawer-rename-paths'
import { computeMemoizedMutableInlineChatBaselineKey } from '@/components/inline-chat/inline-chat-drawer-baseline-cache'
import type { InlineChatSectionDrawerProps } from '@/components/inline-chat/InlineChatSectionDrawer'
import {
  useDiffEditorEffectiveSideBySide,
  useDiffInlineChatAnchors
} from '../monaco-view/diff-viewer-inline-chat-state'
import { revealDiffInlineChatAnchor } from '../monaco-view/diff-viewer-props'
import {
  CombinedDiffRevealContext,
  PRDiffInlineChatContext,
  usePendingSectionReveal
} from './diff-section-item-props'
import type { InlineChatRevealAnchorRequest } from '@/components/inline-chat/inline-chat-reveal-contract'
import { areInlineChatViewTargetsEqual } from '@/store/slices/inline-chat/inline-chat-state-equality'
import { useDiffViewerSelection } from '../../agent-selection/install-editor-selection-agent-actions'
import type { DiffSection } from './diff-section-types'

function prefixRelativePath(prefix: string, relativePath: string): string {
  const normalizedPath = normalizeRelativePath(relativePath)
  const normalizedPrefix = normalizeRelativePath(prefix)
  return normalizedPrefix ? `${normalizedPrefix}/${normalizedPath}` : normalizedPath
}

function resolveCombinedDiffSectionTarget(
  section: DiffSection,
  worktreeId?: string
): {
  relativePath: string
  originalRelativePath: string
  sourceWorktreeId: string | null
} {
  const readsOldPath = !section.area || (section.area === 'staged' && section.status === 'renamed')
  const rawOriginal = (readsOldPath && section.oldPath) || section.path
  if (!worktreeId || worktreeId.startsWith('github-pr:')) {
    return {
      relativePath: section.path,
      originalRelativePath: rawOriginal,
      sourceWorktreeId: worktreeId ?? null
    }
  }
  const state = useAppStore.getState()
  const subRepoWorktree = state.getKnownWorktreeById(worktreeId)
  if (!subRepoWorktree) {
    return {
      relativePath: section.path,
      originalRelativePath: rawOriginal,
      sourceWorktreeId: worktreeId
    }
  }

  let folderOwnerId: string | null = null
  if (state.activeWorktreeId?.startsWith('folder:')) {
    folderOwnerId = state.activeWorktreeId
  } else {
    const index = editorPlacementIndex(state.unifiedTabsByWorktree)
    for (const file of state.openFiles) {
      if (file.worktreeId !== worktreeId || !file.diffSource?.startsWith('combined-')) {
        continue
      }
      const workspaces = index.workspacesByEntityId.get(file.id)
      const folderWorkspaceId = workspaces
        ? Array.from(workspaces).find((id) => id.startsWith('folder:'))
        : undefined
      if (folderWorkspaceId) {
        folderOwnerId = folderWorkspaceId
        break
      }
    }
  }

  if (folderOwnerId && folderOwnerId !== worktreeId) {
    const folderWorktree = state.getKnownWorktreeById(folderOwnerId)
    if (folderWorktree) {
      const subRepoPrefix = relativePathInsideRoot(folderWorktree.path, subRepoWorktree.path)
      if (subRepoPrefix !== null) {
        return {
          relativePath: prefixRelativePath(subRepoPrefix, section.path),
          originalRelativePath: prefixRelativePath(subRepoPrefix, rawOriginal),
          sourceWorktreeId: folderOwnerId
        }
      }
    }
  }

  return {
    relativePath: section.path,
    originalRelativePath: rawOriginal,
    sourceWorktreeId: worktreeId
  }
}

function captureSectionText(text: string, baselineText: string | null) {
  return { text, baselineText, revision: Symbol('section-text') }
}

function canResolveDiffSection(section: DiffSection, visible: boolean): boolean {
  return (
    visible &&
    !section.collapsed &&
    !section.loading &&
    !section.error &&
    section.diffResult?.kind === 'text'
  )
}

export function useCombinedDiffSectionSelection(
  diffEditorRef: RefObject<monacoEditor.IStandaloneDiffEditor | null>,
  diff: monacoEditor.IStandaloneDiffEditor | null,
  section: DiffSection,
  language: string,
  worktreeId: string | undefined,
  options: {
    readonly fileId?: string
    readonly viewStateId?: string
    readonly toggleSideBySide?: () => void
    readonly runtimeEnvironmentId?: string | null
    readonly isLargeDiffLimited: boolean
    readonly visible: boolean
    readonly sideBySide: boolean
  }
): InlineChatSectionDrawerProps | null {
  const { fileId, sideBySide, isLargeDiffLimited } = options
  const localScope = useId()
  const viewStateId = options.viewStateId ?? localScope
  const pr = useContext(PRDiffInlineChatContext)
  const navigation = useContext(CombinedDiffRevealContext)
  const isPR = worktreeId?.startsWith('github-pr:') === true
  const resolved = resolveCombinedDiffSectionTarget(section, worktreeId)
  const enabled =
    canResolveDiffSection(section, options.visible) &&
    resolved.sourceWorktreeId === worktreeId &&
    Boolean(isPR ? pr : fileId)
  const { state, openFile, gitStatusEntries } = useInlineChatEligibilityStoreState({
    enabled,
    worktreeId,
    fileId
  })
  const effective = useDiffEditorEffectiveSideBySide(diffEditorRef, diff, sideBySide)
  const loaded = openFile
    ? readCombinedSectionSource(
        section,
        captureCombinedSectionSource(state, openFile, section, gitStatusEntries)
      )
    : null
  const generation = loaded?.generation
  const baselineText =
    section.diffResult?.kind === 'text' && !isLargeDiffLimited
      ? section.diffResult.modifiedContent
      : null
  const live = useMemo(
    () => captureSectionText(section.modifiedContent, baselineText),
    [section.modifiedContent, baselineText]
  )
  const { key, area, contentGeneration = 0 } = section
  const owner = generation
    ? {
        key,
        area,
        generation,
        liveRevision: live.revision,
        modelGeneration: contentGeneration,
        viewStateId,
        path: section.path,
        fileRepoHeadSha: loaded.fileRepoHeadSha,
        indexOid: loaded.indexOid
      }
    : undefined
  const resolve = (side: 'original' | 'modified') => {
    const sha = side === 'original' ? pr?.baseSha : pr?.headSha
    const viewTarget = isPR && sha ? { kind: 'commit' as const, commitSha: sha } : loaded?.[side]
    if (!enabled || !viewTarget) {
      return null
    }
    return resolveMonacoInlineChatTarget(state, openFile, gitStatusEntries, {
      fileId,
      worktreeId,
      side,
      viewTarget,
      relativePath: side === 'original' ? resolved.originalRelativePath : resolved.relativePath,
      combinedSectionArea: section.area ?? null,
      workingTreeOldPath: viewTarget.kind === 'commit' ? null : undefined,
      runtimeEnvironmentId: isPR ? pr?.runtimeEnvironmentId : options.runtimeEnvironmentId,
      worktreePath: pr?.worktreePath,
      worktreeSelector: pr?.worktreeSelector
    })
  }
  const primary = resolve('modified')
  const original = resolve('original')
  const shared = {
    section: owner,
    fileId,
    combinedSectionArea: section.area ?? null,
    runtimeEnvironmentId: isPR ? pr?.runtimeEnvironmentId : options.runtimeEnvironmentId,
    worktreePath: pr?.worktreePath,
    worktreeSelector: pr?.worktreeSelector
  }
  const meta = {
    ...resolved,
    language,
    worktreeId: resolved.sourceWorktreeId,
    viewStateId,
    sectionKey: section.key,
    effectiveDiffLayout: effective ? ('side-by-side' as const) : ('inline' as const),
    originalInlineChat: {
      ...shared,
      viewTarget: original?.request.viewTarget,
      resolutionKey: original?.defaultKey,
      workingTreeOldPath: original?.request.workingTreeOldPath ?? null,
      baselineText: isLargeDiffLimited ? null : section.originalContent,
      disabled: !original || !effective || isLargeDiffLimited
    },
    modifiedInlineChat: {
      ...shared,
      viewTarget: primary?.request.viewTarget,
      resolutionKey: primary?.defaultKey,
      workingTreeOldPath: primary?.request.workingTreeOldPath ?? null,
      disabled: !primary || isLargeDiffLimited || loaded?.stale === true,
      baselineText: live.baselineText,
      liveText: live.text,
      isDirty: section.dirty
    }
  }
  useDiffViewerSelection(diffEditorRef, diff?.getModifiedEditor() ?? null, meta)
  useDiffInlineChatAnchors(diff, meta, section.originalContent, section.modifiedContent)
  const reveal = (request: InlineChatRevealAnchorRequest, signal?: AbortSignal) => {
    const target = request.side === 'original' ? original : primary
    if (
      !target ||
      (loaded?.stale && target === primary) ||
      target.request.filePath !== request.relativePath ||
      !areInlineChatViewTargetsEqual(target.request.viewTarget, request.viewTarget)
    ) {
      return { handled: false as const, reason: 'unavailable' as const }
    }
    return revealDiffInlineChatAnchor(diffEditorRef.current, request, effective, signal)
  }
  usePendingSectionReveal(
    navigation,
    section.key,
    options.visible && !section.collapsed ? diff : null,
    effective,
    generation,
    loaded?.stale,
    reveal
  )
  if (!primary || (loaded?.stale && !original && !isLargeDiffLimited)) {
    return null
  }
  const { hostId, worktree, worktreeId: ownerId } = primary.eligible
  return {
    hostId,
    worktree,
    worktreeId: ownerId,
    section: owner,
    sectionDirty: section.dirty,
    primaryTargetStale: loaded?.stale && !isLargeDiffLimited,
    primaryTargetLoadFailed: loaded?.stale,
    absoluteFilePath: openFile?.filePath,
    fileId,
    viewStateId,
    sectionKey: section.key,
    filePath: primary.request.filePath,
    originalFilePath: original?.request.filePath,
    workingTreeOldPath: primary.request.workingTreeOldPath,
    originalWorkingTreeOldPath: original?.request.workingTreeOldPath,
    primaryViewTarget: primary.request.viewTarget,
    originalViewTarget: original?.request.viewTarget,
    primarySurfaceKind: 'monaco-diff-modified',
    originalSurfaceKind: 'monaco-diff-original',
    baselineText,
    liveText: live.text,
    primaryBaselineKey: computeMemoizedMutableInlineChatBaselineKey({
      viewTarget: primary.request.viewTarget,
      baselineText: loaded?.stale ? null : baselineText,
      diskSignature: openFile?.lastKnownDiskSignature,
      sourceObject: section.diffResult ?? undefined,
      slot: 'primary'
    }),
    originalBaselineKey: original
      ? computeMemoizedMutableInlineChatBaselineKey({
          viewTarget: original.request.viewTarget,
          baselineText: isLargeDiffLimited ? null : section.originalContent,
          diskSignature: undefined,
          sourceObject: section.diffResult ?? undefined,
          slot: 'original'
        })
      : null,
    isUnifiedDiff: !sideBySide,
    isLargeDiffLimited,
    onSwitchToSideBySide: sideBySide ? undefined : (pr?.switchLayout ?? options.toggleSideBySide),
    onRevealAnchor: navigation?.navigate ?? reveal
  }
}
