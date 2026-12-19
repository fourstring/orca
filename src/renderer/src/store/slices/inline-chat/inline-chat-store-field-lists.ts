import type { AppState } from '../../types'

export type FocusedInlineChatEditorState = Pick<
  AppState,
  | 'activeWorkspaceKey'
  | 'activeWorktreeId'
  | 'activeView'
  | 'activePendingCreationId'
  | 'pendingWorktreeCreations'
  | 'activeTabType'
  | 'activeFileId'
  | 'activeGroupIdByWorktree'
  | 'groupsByWorktree'
  | 'unifiedTabsByWorktree'
  | 'activeWorkspaceExecutionHostId'
>

export type CurrentInlineChatSectionState = Pick<
  AppState,
  | 'openFiles'
  | 'repos'
  | 'worktreesByRepo'
  | 'detectedWorktreesByRepo'
  | 'folderWorkspaces'
  | 'projectGroups'
  | 'runtimeEnvironments'
  | 'runtimeEnvironmentCatalogHydrated'
  | 'removedRuntimeEnvironmentIds'
  | 'gitStatusByWorktree'
  | 'gitStatusHeadByWorktree'
  | 'gitBranchCompareSummaryByWorktree'
  | 'getKnownWorktreeById'
>

export const DIFF_SOURCE_KEY_STORE_FIELDS = [
  'repos',
  'worktreesByRepo',
  'detectedWorktreesByRepo',
  'folderWorkspaces',
  'projectGroups',
  'runtimeEnvironments',
  'runtimeEnvironmentCatalogHydrated',
  'removedRuntimeEnvironmentIds',
  'gitStatusByWorktree'
] as const

export const EFFECTIVE_DRAFT_STORE_FIELDS = [
  'editorDrafts',
  'editorBufferIdOf',
  'editorBufferViews'
] as const
