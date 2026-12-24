import type { Tab } from '../../../../../shared/workspace-layout/tab-groups/tab-types'
import type { MarkdownViewMode, OpenFile } from '@/store/slices/editor/types/open-file'
import type { AppState } from '@/store/types'
import {
  buildTabViewModeRefForFile,
  readTabViewModeOverride,
  setTabViewModeOverride
} from './tab-view-mode-overrides'
import { resolveTabDisplayForFile } from './tab-view-state-content-key'

export function resolveTargetTabForFileAction(
  state: Pick<
    AppState,
    'unifiedTabsByWorktree' | 'activeWorktreeId' | 'activeTabId' | 'getActiveTab'
  >,
  file: OpenFile,
  preferredTab?: Tab | null
): Tab | null {
  if (preferredTab && preferredTab.entityId === file.id) {
    return preferredTab
  }
  const activeInFileWt = state.getActiveTab?.(file.worktreeId)
  if (activeInFileWt && activeInFileWt.entityId === file.id) {
    return activeInFileWt
  }
  if (state.activeWorktreeId) {
    const activeInFocusedWt = state.getActiveTab?.(state.activeWorktreeId)
    if (activeInFocusedWt && activeInFocusedWt.entityId === file.id) {
      return activeInFocusedWt
    }
  }
  if (state.activeTabId) {
    for (const tabs of Object.values(state.unifiedTabsByWorktree)) {
      const activeMatch = tabs.find(
        (tab) => tab.id === state.activeTabId && tab.entityId === file.id
      )
      if (activeMatch) {
        return activeMatch
      }
    }
  }
  const ownMatch = (state.unifiedTabsByWorktree[file.worktreeId] ?? []).find(
    (tab) => tab.entityId === file.id
  )
  if (ownMatch) {
    return ownMatch
  }
  for (const tabs of Object.values(state.unifiedTabsByWorktree)) {
    const anyMatch = tabs.find((tab) => tab.entityId === file.id)
    if (anyMatch) {
      return anyMatch
    }
  }
  return null
}

function countOpenTabsForFile(
  tabsByWorktree: AppState['unifiedTabsByWorktree'],
  fileId: string
): number {
  let count = 0
  for (const tabs of Object.values(tabsByWorktree)) {
    for (const tab of tabs) {
      if (tab.entityId === fileId) {
        count += 1
      }
    }
  }
  return count
}

export function readEffectiveTabEditorViewMode(
  state: Pick<AppState, 'unifiedTabsByWorktree' | 'editorViewMode'>,
  file: OpenFile,
  tab: Tab | null
): 'edit' | 'changes' {
  const display = resolveTabDisplayForFile(state, file, tab?.id, tab)
  const modeRef = buildTabViewModeRefForFile(file, tab?.id, display)
  const override = modeRef ? readTabViewModeOverride(modeRef)?.editorViewMode : undefined
  return override ?? state.editorViewMode[file.id] ?? 'edit'
}

export function applyTargetTabEditorViewMode(
  state: Pick<AppState, 'unifiedTabsByWorktree' | 'setEditorViewMode'>,
  file: OpenFile,
  tab: Tab | null,
  nextMode: 'edit' | 'changes'
): void {
  const display = resolveTabDisplayForFile(state, file, tab?.id, tab)
  const modeRef = buildTabViewModeRefForFile(file, tab?.id, display)
  if (modeRef && countOpenTabsForFile(state.unifiedTabsByWorktree, file.id) > 1) {
    setTabViewModeOverride(modeRef, { editorViewMode: nextMode })
    return
  }
  if (modeRef) {
    setTabViewModeOverride(modeRef, { editorViewMode: undefined })
  }
  state.setEditorViewMode(file.id, nextMode)
}

export function applyTargetTabMarkdownViewMode(
  state: Pick<AppState, 'unifiedTabsByWorktree'>,
  file: OpenFile,
  tab: Tab | null,
  nextMode: MarkdownViewMode,
  setMarkdownViewMode: (fileId: string, mode: 'source') => void
): void {
  const display = resolveTabDisplayForFile(state, file, tab?.id, tab)
  const modeRef = buildTabViewModeRefForFile(file, tab?.id, display)
  if (modeRef && countOpenTabsForFile(state.unifiedTabsByWorktree, file.id) > 1) {
    setTabViewModeOverride(modeRef, { markdownViewMode: nextMode })
    return
  }
  if (modeRef) {
    setTabViewModeOverride(modeRef, { markdownViewMode: undefined })
  }
  if (nextMode === 'source') {
    setMarkdownViewMode(file.id, 'source')
  }
}
