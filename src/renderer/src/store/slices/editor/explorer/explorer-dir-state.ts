import type { EditorGet, EditorSet } from '../types/editor-set-get'
import { isPathInsideOrEqual } from '../../../../../../shared/file-access/cross-platform-path'
import type { TreeNode } from '@/components/right-sidebar/file-explorer/tree/file-explorer-types'
import { isPrimaryRightSidebarDetached } from '../../right-sidebar/right-sidebar-dock-mode'
import { forwardRightSidebarRouteIntent } from '../../right-sidebar/right-sidebar-route-intent'

export type PendingExplorerReveal = {
  worktreeId: string
  filePath: string
  requestId: number
  flash?: boolean
  inlineAction?: {
    owner: string
    run: (row: TreeNode) => void
  }
}

export type ExplorerDirState = {
  expandedDirs: Record<string, Set<string>>
  collapseAllDirs: (worktreeId: string) => void
  collapseDirSubtree: (worktreeId: string, dirPath: string) => void
  toggleDir: (worktreeId: string, dirPath: string) => void
  pendingExplorerReveal: PendingExplorerReveal | null
  revealInExplorer: (
    worktreeId: string,
    filePath: string,
    inlineAction?: PendingExplorerReveal['inlineAction']
  ) => void
  clearPendingExplorerReveal: (expected?: PendingExplorerReveal) => void
}

export function createExplorerDirState(set: EditorSet, get: EditorGet): ExplorerDirState {
  return {
    expandedDirs: {},
    collapseAllDirs: (worktreeId) =>
      set((s) => {
        const current = s.expandedDirs[worktreeId]
        if (!current?.size) {
          return s
        }
        return {
          expandedDirs: {
            ...s.expandedDirs,
            [worktreeId]: new Set<string>()
          }
        }
      }),
    collapseDirSubtree: (worktreeId, dirPath) =>
      set((s) => {
        const current = s.expandedDirs[worktreeId]
        if (!current?.size) {
          return s
        }
        const next = new Set(
          Array.from(current).filter((expandedDir) => !isPathInsideOrEqual(dirPath, expandedDir))
        )
        if (next.size === current.size) {
          return s
        }
        return { expandedDirs: { ...s.expandedDirs, [worktreeId]: next } }
      }),
    toggleDir: (worktreeId, dirPath) =>
      set((s) => {
        const current = s.expandedDirs[worktreeId] ?? new Set<string>()
        const next = new Set(current)
        if (next.has(dirPath)) {
          next.delete(dirPath)
        } else {
          next.add(dirPath)
        }
        return { expandedDirs: { ...s.expandedDirs, [worktreeId]: next } }
      }),
    pendingExplorerReveal: null,
    revealInExplorer: (worktreeId, filePath, inlineAction) => {
      const current = get()
      if (isPrimaryRightSidebarDetached(current)) {
        if (current.rightSidebarOpen) {
          set({ rightSidebarOpen: false, rightSidebarEffectiveTab: null })
        }
        // inlineAction callbacks are panel-local functions and are omitted across WindowBus.
        forwardRightSidebarRouteIntent({
          kind: 'reveal-file',
          filePath,
          ...(worktreeId ? { worktreeId } : {})
        })
        return
      }
      set((s) => ({
        rightSidebarOpen: true,
        rightSidebarTab: 'explorer',
        rightSidebarExplorerView: 'files',
        rightSidebarRouteRequestId: s.rightSidebarRouteRequestId + 1,
        rightSidebarExplorerViewByWorktree: {
          ...s.rightSidebarExplorerViewByWorktree,
          [worktreeId]: 'files'
        },
        pendingExplorerReveal: {
          worktreeId,
          filePath,
          requestId: Date.now(),
          ...(inlineAction ? { inlineAction } : {})
        }
      }))
    },
    clearPendingExplorerReveal: (expected) =>
      set((state) =>
        expected && state.pendingExplorerReveal !== expected
          ? state
          : { pendingExplorerReveal: null }
      )
  }
}
