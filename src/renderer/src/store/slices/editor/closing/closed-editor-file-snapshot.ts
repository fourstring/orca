import type { AppState } from '../../../types'
import {
  getRecentlyClosedTabPosition,
  type RecentlyClosedTabPosition
} from '../../tabs/recently-closed-tab-position'
import { pushRecentlyClosedTabKind } from '../../tabs/recently-closed-tabs'
import {
  MAX_RECENT_CLOSED_EDITOR_TABS,
  type ClosedEditorTabSnapshot,
  type OpenFile
} from '../types/open-file'

export function closedEditorFileSnapshot(
  closedFile: OpenFile
): Omit<OpenFile, 'id' | 'isDirty' | 'mirroredFromRuntimeSession'> {
  const { id: _id, isDirty: _dirty, mirroredFromRuntimeSession: _mirrored, ...snap } = closedFile
  return snap
}

export function appendRecentlyClosedEditorFile(args: {
  state: AppState
  closedFile: OpenFile
  worktreeId: string
  fileId: string
  closedPosition: RecentlyClosedTabPosition | undefined
  layoutOwnerIsMain: boolean
}): Pick<AppState, 'recentlyClosedEditorTabsByWorktree' | 'recentlyClosedTabKindsByWorktree'> {
  const { state, closedFile, worktreeId, fileId, closedPosition, layoutOwnerIsMain } = args
  const snap: ClosedEditorTabSnapshot = closedEditorFileSnapshot(closedFile)
  const stack = state.recentlyClosedEditorTabsByWorktree[worktreeId] ?? []
  const position = layoutOwnerIsMain
    ? closedPosition
    : getRecentlyClosedTabPosition(state, worktreeId, fileId)
  return {
    recentlyClosedEditorTabsByWorktree: {
      ...state.recentlyClosedEditorTabsByWorktree,
      [worktreeId]: [
        { ...snap, reopenId: fileId, ...(position ? { position } : {}) },
        ...stack
      ].slice(0, MAX_RECENT_CLOSED_EDITOR_TABS)
    },
    recentlyClosedTabKindsByWorktree: pushRecentlyClosedTabKind(
      state.recentlyClosedTabKindsByWorktree,
      worktreeId,
      'editor'
    )
  }
}
