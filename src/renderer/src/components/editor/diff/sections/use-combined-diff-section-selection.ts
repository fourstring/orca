import type { RefObject } from 'react'
import type { editor as monacoEditor } from 'monaco-editor'
import { useAppStore } from '@/store/index'
import { editorPlacementIndex } from '@/store/slices/editor/tabs/workspace-editor-files'
import {
  normalizeRelativePath,
  relativePathInsideRoot
} from '../../../../../../shared/file-access/cross-platform-path'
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
  worktreeId?: string
): void {
  const resolved = resolveCombinedDiffSectionTarget(section, worktreeId)
  useDiffViewerSelection(diffEditorRef, mountedEditor, {
    relativePath: resolved.relativePath,
    originalRelativePath: resolved.originalRelativePath,
    language,
    worktreeId: resolved.sourceWorktreeId
  })
}
