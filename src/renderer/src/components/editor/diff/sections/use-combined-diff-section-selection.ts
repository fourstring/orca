import { useContext, useId, useLayoutEffect, type RefObject } from 'react'
import type { editor as monacoEditor } from 'monaco-editor'
import { useAppStore } from '@/store/index'
import { editorPlacementIndex } from '@/store/slices/editor/tabs/workspace-editor-files'
import {
  normalizeRelativePath,
  relativePathInsideRoot
} from '../../../../../../shared/file-access/cross-platform-path'
import { deriveCombinedSectionTarget } from '../../agent-selection/inline-chat-view-target-derivation'
import { useInlineChatEligibilityStoreState } from '@/components/inline-chat/inline-chat-floating-workspace-path'
import { resolveMonacoInlineChatTarget } from '@/components/inline-chat/inline-chat-drawer-rename-paths'
import { computeMemoizedMutableInlineChatBaselineKey } from '@/components/inline-chat/inline-chat-drawer-baseline-cache'
import type { InlineChatSectionDrawerProps } from '@/components/inline-chat/InlineChatSectionDrawer'
import {
  useDiffEditorEffectiveSideBySide,
  useDiffInlineChatAnchors
} from '../monaco-view/diff-viewer-inline-chat-state'
import { revealDiffInlineChatAnchor } from '../monaco-view/diff-viewer-props'
import { CombinedDiffRevealContext, PRDiffInlineChatContext } from './diff-section-item-props'
import { registerInlineChatSurface } from '@/components/inline-chat/inline-chat-surface-registry'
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
  const rawOriginal = section.oldPath || section.path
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
  const baselineText =
    section.diffResult?.kind === 'text' && !isLargeDiffLimited
      ? section.diffResult.modifiedContent
      : null
  const resolve = (side: 'original' | 'modified') => {
    const sha = side === 'original' ? pr?.baseSha : pr?.headSha
    const viewTarget =
      isPR && sha
        ? { kind: 'commit' as const, commitSha: sha }
        : openFile
          ? deriveCombinedSectionTarget(state, openFile, side, section.area)
          : null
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
      workingTreeOldPath:
        viewTarget.kind === 'commit' ? null : side === 'modified' ? section.oldPath : undefined,
      runtimeEnvironmentId: isPR ? pr?.runtimeEnvironmentId : options.runtimeEnvironmentId,
      worktreePath: pr?.worktreePath,
      worktreeSelector: pr?.worktreeSelector
    })
  }
  const primary = resolve('modified')
  const original = resolve('original')
  const shared = {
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
      disabled: !original || !effective || isLargeDiffLimited
    },
    modifiedInlineChat: {
      ...shared,
      viewTarget: primary?.request.viewTarget,
      resolutionKey: primary?.defaultKey,
      workingTreeOldPath: primary?.request.workingTreeOldPath ?? null,
      disabled: !primary || isLargeDiffLimited,
      baselineText,
      liveText: section.modifiedContent,
      isDirty: section.dirty
    }
  }
  useDiffViewerSelection(diffEditorRef, diff?.getModifiedEditor() ?? null, meta)
  useDiffInlineChatAnchors(diff, meta, section.originalContent, section.modifiedContent)
  const reveal = (request: InlineChatRevealAnchorRequest) => {
    const target = request.side === 'original' ? original : primary
    if (
      !target ||
      target.request.filePath !== request.relativePath ||
      !areInlineChatViewTargetsEqual(target.request.viewTarget, request.viewTarget)
    ) {
      return { handled: false as const, reason: 'unavailable' as const }
    }
    return revealDiffInlineChatAnchor(diffEditorRef.current, request, effective)
  }
  useLayoutEffect(() => {
    const request = navigation?.pending
    if (
      navigation &&
      request?.sectionKey === section.key &&
      options.visible &&
      !section.collapsed &&
      diff
    ) {
      navigation.finish(request, reveal(request).handled)
    }
  })
  useLayoutEffect(() => {
    if (!navigation || !fileId || isLargeDiffLimited) {
      return
    }
    const handles = (['original', 'modified'] as const).map((side) =>
      registerInlineChatSurface({
        fileId,
        viewStateId,
        sectionKey: section.key,
        side,
        surfaceKind: side === 'original' ? 'monaco-diff-original' : 'monaco-diff-modified',
        hasLiveSelection: () => false,
        captureVerifiedSelection: () => null,
        revealAnchor: navigation.navigate
      })
    )
    return () => handles.forEach((handle) => handle.dispose())
  }, [fileId, isLargeDiffLimited, navigation, section.key, viewStateId])
  if (!primary) {
    return null
  }
  const { hostId, worktree, worktreeId: owner } = primary.eligible
  return {
    hostId,
    worktree,
    worktreeId: owner,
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
    liveText: section.modifiedContent,
    primaryBaselineKey: computeMemoizedMutableInlineChatBaselineKey({
      viewTarget: primary.request.viewTarget,
      baselineText,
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
    onRevealAnchor: (request) =>
      diffEditorRef.current || !navigation ? reveal(request) : navigation.navigate(request)
  }
}
