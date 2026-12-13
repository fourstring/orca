import type { RefObject } from 'react'
import type { editor as monacoEditor } from 'monaco-editor'
import { useAppStore } from '@/store/index'
import { editorPlacementIndex } from '@/store/slices/editor/tabs/workspace-editor-files'
import {
  normalizeRelativePath,
  relativePathInsideRoot
} from '../../../../../../shared/file-access/cross-platform-path'
import type { InlineChatSelectionContext } from '../../agent-selection/inline-chat-selection-eligibility'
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
      sourceWorktreeId: null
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

/** Binds cross-window agent selection actions on both sides of a CombinedDiff section editor. */
export function useCombinedDiffSectionSelection(
  diffEditorRef: RefObject<monacoEditor.IStandaloneDiffEditor | null>,
  mountedEditor: monacoEditor.ICodeEditor | null,
  section: DiffSection,
  language: string,
  worktreeId?: string,
  inlineChatOptions?: {
    readonly fileId?: string
    readonly runtimeEnvironmentId?: string | null
    readonly isLargeDiffLimited?: boolean
  }
): void {
  const resolved = resolveCombinedDiffSectionTarget(section, worktreeId)
  const disableInlineChat =
    !worktreeId ||
    worktreeId.startsWith('github-pr:') ||
    inlineChatOptions?.isLargeDiffLimited === true ||
    resolved.sourceWorktreeId !== worktreeId
  const sharedInlineChat: InlineChatSelectionContext = disableInlineChat
    ? { disabled: true }
    : {
        ...(inlineChatOptions?.fileId ? { fileId: inlineChatOptions.fileId } : {}),
        ...(inlineChatOptions?.runtimeEnvironmentId !== undefined
          ? { runtimeEnvironmentId: inlineChatOptions.runtimeEnvironmentId }
          : {}),
        combinedSectionArea: section.area ?? null
      }
  const modifiedInlineChat: InlineChatSelectionContext =
    !disableInlineChat && section.area === 'unstaged'
      ? {
          ...sharedInlineChat,
          isDirty: section.dirty,
          ...(section.diffResult?.kind === 'text'
            ? { baselineText: section.diffResult.modifiedContent }
            : {})
        }
      : sharedInlineChat

  useDiffViewerSelection(diffEditorRef, mountedEditor, {
    relativePath: resolved.relativePath,
    originalRelativePath: resolved.originalRelativePath,
    language,
    worktreeId: resolved.sourceWorktreeId,
    originalInlineChat: sharedInlineChat,
    modifiedInlineChat
  })
}
