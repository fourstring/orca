import { useCallback, useRef, type RefObject } from 'react'
import { detectLanguage } from '../../../../../../shared/editor-language/editor-language-detect'
import type { ExecutionHostId } from '../../../../../../shared/execution-host/execution-host'
import { getActiveSidebarWorkspaceId } from '../../../../../../shared/workspace/identity/workspace-scope'
import { getDiffCommentSource } from '@/lib/source-control/review/comments/diff-comment-compat'
import { joinHostRelativeFilePath } from '@/lib/path'
import { useAppStore } from '@/store'
import type { AppState } from '@/store/types'
import { selectActiveTabForWorktree } from '@/store/slices/tabs/active-tab-selection'
import { listedPathSpelling } from '../../../../../../shared/git/status/git-path-decoration'
import { worktreeHostFoldsUnicodeSpellings } from '@/runtime/hosts/platform/worktree-host-folds-unicode-spellings'
import type {
  GitBranchChangeEntry,
  GitBranchCompareSummary
} from '../../../../../../shared/git/diff/git-diff-compare-types'
import type { DiffComment } from '../../../../../../shared/file-review/diff-comment-types'
import type { GitStatusEntry } from '../../../../../../shared/git/status/git-status-types'
import type { OpenFileOptions } from '@/store/slices/editor/types/editor-files-slice'
import {
  sourceControlScopeRuntimeEnvironmentId,
  useSourceControlScope
} from '../panel/worktree-scope'
import {
  cancelSourceControlEditorRevealFrames,
  requestSourceControlEditorRevealFrame
} from './editor-reveal-frames'

type NoteRevealBinding = {
  readonly groupId: string | null
  readonly viewStateId: string | undefined
  readonly hostId: ExecutionHostId | null
}

function resolveActiveNoteRevealBinding(
  state: AppState,
  params: {
    targetWorkspaceId: string
    targetFileId: string
    expectedHostId: ExecutionHostId | null
  }
): NoteRevealBinding | null {
  const { targetWorkspaceId, targetFileId, expectedHostId } = params
  if (state.activeView !== undefined && state.activeView !== 'terminal') {
    return null
  }
  const activeWorkspace = getActiveSidebarWorkspaceId(
    state.activeWorkspaceKey,
    state.activeWorktreeId
  )
  if (activeWorkspace && activeWorkspace !== targetWorkspaceId) {
    return null
  }
  const activeHostId = state.activeWorkspaceExecutionHostId ?? null
  if (expectedHostId && activeHostId && activeHostId !== expectedHostId) {
    return null
  }
  const workspaceGroups = state.groupsByWorktree?.[targetWorkspaceId]
  if (workspaceGroups && workspaceGroups.length > 0) {
    const activeTab = selectActiveTabForWorktree(state, targetWorkspaceId)
    if (
      !activeTab ||
      activeTab.contentType !== 'editor' ||
      activeTab.entityId !== targetFileId ||
      (expectedHostId && activeTab.executionHostId && activeTab.executionHostId !== expectedHostId)
    ) {
      return null
    }
    return {
      groupId: activeTab.groupId,
      viewStateId: activeTab.id,
      hostId: activeTab.executionHostId ?? activeHostId
    }
  }
  const selectedFileId = state.activeFileIdByWorktree?.[targetWorkspaceId] ?? state.activeFileId
  const selectedTabType = state.activeTabTypeByWorktree?.[targetWorkspaceId] ?? state.activeTabType
  if (selectedFileId !== targetFileId || selectedTabType === 'terminal') {
    return null
  }
  return {
    groupId: state.activeGroupIdByWorktree?.[targetWorkspaceId] ?? null,
    viewStateId: undefined,
    hostId: activeHostId
  }
}

export type SourceControlNoteOpening = {
  handleOpenComment: (comment: DiffComment) => void
  setSourceControlRoot: (node: HTMLDivElement | null) => void
}

export function useSourceControlNoteOpening({
  activeWorktreeId,
  worktreePath,
  entries,
  branchEntries,
  branchSummary,
  handleOpenDiff,
  openCommittedDiff,
  sourceControlRef
}: {
  activeWorktreeId: string | null
  worktreePath: string | null
  entries: GitStatusEntry[]
  branchEntries: GitBranchChangeEntry[]
  branchSummary: GitBranchCompareSummary | null
  handleOpenDiff: (entry: GitStatusEntry) => void
  openCommittedDiff: (entry: GitBranchChangeEntry) => void
  sourceControlRef: RefObject<HTMLDivElement | null>
}): SourceControlNoteOpening {
  const scope = useSourceControlScope()
  const placementWorkspaceId = scope?.placementWorkspaceId
  const executionHostId = scope?.executionHostId
  const runtimeEnvironmentId = sourceControlScopeRuntimeEnvironmentId(scope)
  const pendingCommentEditorRevealFrameIdsRef = useRef<number[]>([])
  const noteOpenTokenRef = useRef(0)
  const setSourceControlRoot = useCallback(
    (node: HTMLDivElement | null) => {
      // Cancel surface-owned reveal frames on ref detach instead of waiting for passive effect cleanup.
      if (node === null) {
        noteOpenTokenRef.current += 1
        cancelSourceControlEditorRevealFrames(pendingCommentEditorRevealFrameIdsRef)
      }
      sourceControlRef.current = node
    },
    [sourceControlRef]
  )

  // Choose the owning diff by relative path: unstaged, then branch, then editor fallback.
  const handleOpenComment = useCallback(
    (comment: DiffComment) => {
      if (!activeWorktreeId || !worktreePath) {
        return
      }
      const filePath = comment.filePath
      const commentId = comment.id
      const targetWorkspaceId = placementWorkspaceId ?? activeWorktreeId
      const expectedHostId =
        executionHostId ?? useAppStore.getState().activeWorkspaceExecutionHostId ?? null
      // A folder section opens the note in its folder's active group; the file stays the child worktree's.
      const placementGroupId = placementWorkspaceId
        ? useAppStore.getState().activeGroupIdByWorktree[placementWorkspaceId]
        : undefined
      const openOptions: OpenFileOptions = {
        ...(placementWorkspaceId
          ? {
              placementWorkspaceId,
              executionHostId,
              ...(placementGroupId ? { targetGroupId: placementGroupId } : {})
            }
          : {}),
        requireSelectionForResult: true
      }
      const scopedRuntime = runtimeEnvironmentId === undefined ? {} : { runtimeEnvironmentId }
      // Clear any dangling prior scroll request; only the diff branches below re-stamp it.
      const noteOpenToken = ++noteOpenTokenRef.current
      const priorPendingReveal = useAppStore.getState().pendingEditorReveal
      cancelSourceControlEditorRevealFrames(pendingCommentEditorRevealFrameIdsRef)
      useAppStore.getState().setScrollToDiffCommentId(null)
      const openInEditor = (isMarkdownNote: boolean): void => {
        const absPath = joinHostRelativeFilePath(worktreePath, filePath)
        const language = detectLanguage(filePath)
        const opened = useAppStore.getState().openFile(
          {
            filePath: absPath,
            relativePath: filePath,
            worktreeId: activeWorktreeId,
            language,
            mode: 'edit',
            ...scopedRuntime
          },
          openOptions
        )
        const applyEditorNoteReveal = (targetFileId: string | undefined): void => {
          if (!targetFileId || noteOpenTokenRef.current !== noteOpenToken) {
            return
          }
          const currentState = useAppStore.getState()
          if (
            currentState.scrollToDiffCommentId !== null ||
            (currentState.pendingEditorReveal !== null &&
              currentState.pendingEditorReveal !== priorPendingReveal)
          ) {
            return
          }
          const binding = resolveActiveNoteRevealBinding(currentState, {
            targetWorkspaceId,
            targetFileId,
            expectedHostId
          })
          if (!binding) {
            return
          }
          const matchesCapturedBinding = (state: AppState): boolean => {
            const latestBinding = resolveActiveNoteRevealBinding(state, {
              targetWorkspaceId,
              targetFileId,
              expectedHostId: binding.hostId ?? expectedHostId
            })
            return (
              latestBinding !== null &&
              latestBinding.groupId === binding.groupId &&
              latestBinding.viewStateId === binding.viewStateId &&
              latestBinding.hostId === binding.hostId
            )
          }
          currentState.setEditorViewMode(targetFileId, 'edit')
          if (isMarkdownNote) {
            currentState.setMarkdownViewMode(targetFileId, 'source')
          }
          currentState.setPendingEditorReveal(null)
          requestSourceControlEditorRevealFrame(pendingCommentEditorRevealFrameIdsRef, () => {
            requestSourceControlEditorRevealFrame(pendingCommentEditorRevealFrameIdsRef, () => {
              const latestState = useAppStore.getState()
              if (
                noteOpenTokenRef.current !== noteOpenToken ||
                latestState.pendingEditorReveal !== null ||
                latestState.scrollToDiffCommentId !== null ||
                !matchesCapturedBinding(latestState)
              ) {
                return
              }
              latestState.setPendingEditorReveal({
                filePath: absPath,
                fileId: targetFileId,
                ...(binding.viewStateId ? { viewStateId: binding.viewStateId } : {}),
                line: comment.lineNumber,
                column: 1,
                matchLength: 0,
                canApply: () =>
                  noteOpenTokenRef.current === noteOpenToken &&
                  matchesCapturedBinding(useAppStore.getState())
              })
              if (commentId) {
                latestState.setScrollToDiffCommentId(commentId)
              }
            })
          })
        }
        if (typeof opened === 'string') {
          applyEditorNoteReveal(opened)
        } else {
          void opened.then(applyEditorNoteReveal)
        }
      }
      if (getDiffCommentSource(comment) === 'markdown') {
        openInEditor(true)
        return
      }
      const isBranchReady = branchSummary?.status === 'ready'
      const gitPath = listedPathSpelling(
        filePath,
        (path) =>
          entries.some((e) => e.path === path) ||
          (isBranchReady && branchEntries.some((e) => e.path === path)),
        () => worktreeHostFoldsUnicodeSpellings(activeWorktreeId, worktreePath)
      )
      const matches = entries.filter((e) => e.path === gitPath)
      const uncommitted =
        matches.find((e) => e.area === 'unstaged') ??
        matches.find((e) => e.area === 'untracked') ??
        matches[0]
      if (uncommitted) {
        handleOpenDiff(uncommitted)
        if (commentId) {
          useAppStore.getState().setScrollToDiffCommentId(commentId)
        }
        return
      }
      const branchEntry = isBranchReady ? branchEntries.find((e) => e.path === gitPath) : undefined
      if (branchEntry) {
        openCommittedDiff(branchEntry)
        if (commentId) {
          useAppStore.getState().setScrollToDiffCommentId(commentId)
        }
        return
      }
      // If neither diff has the file (e.g. an unchanged file commented in the code editor), open edit mode directly.
      openInEditor(false)
    },
    [
      activeWorktreeId,
      branchEntries,
      executionHostId,
      placementWorkspaceId,
      runtimeEnvironmentId,
      branchSummary,
      entries,
      handleOpenDiff,
      openCommittedDiff,
      worktreePath
    ]
  )
  return { handleOpenComment, setSourceControlRoot }
}
