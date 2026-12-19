import { firstOpenFileById } from '@/store/slices/editor/tabs/workspace-editor-files'
import {
  getDefaultMarkdownViewMode,
  getEditorViewLanguage,
  getMarkdownViewModes
} from '@/components/editor/view-mode/markdown-preview-controls'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { selectFloatingWorkspaceShortcutsActive } from '@/store/slices/keybindings/floating-workspace-shortcuts-selector'
import type { AppState } from '@/store/types'
import { FLOATING_TERMINAL_WORKTREE_ID } from '../../../../../shared/workspace/identity/floating-workspace-id'

export const ACTIVE_LSP_EDITOR_TAB_TYPES = new Set<string>(['editor', 'diff', 'combined-diff'])

export type LspSurfaceEligibilityState = Pick<
  AppState,
  'activeTabType' | 'activeFileId' | 'openFiles'
> &
  Partial<AppState>

export function hasLspFileExtension(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/')
  const base = normalized.slice(normalized.lastIndexOf('/') + 1)
  return base.indexOf('.') > 0
}

export function resolveFloatingActiveEditorSelection(
  state: LspSurfaceEligibilityState
): { tabType: string; fileId: string } | null {
  const tabs = state.unifiedTabsByWorktree?.[FLOATING_TERMINAL_WORKTREE_ID]
  if (!tabs || tabs.length === 0) {
    const fallbackFileId = state.activeFileIdByWorktree?.[FLOATING_TERMINAL_WORKTREE_ID]
    return fallbackFileId ? { tabType: 'editor', fileId: fallbackFileId } : null
  }
  const groups = state.groupsByWorktree?.[FLOATING_TERMINAL_WORKTREE_ID] ?? []
  const focusedGroupId = state.activeGroupIdByWorktree?.[FLOATING_TERMINAL_WORKTREE_ID]
  const focusedGroup =
    (focusedGroupId ? groups.find((group) => group.id === focusedGroupId) : undefined) ??
    groups.find((group) => group.activeTabId != null)
  const activeTabId = focusedGroup?.activeTabId
  const activeTab = activeTabId ? tabs.find((tab) => tab.id === activeTabId) : undefined
  if (!activeTab || !ACTIVE_LSP_EDITOR_TAB_TYPES.has(activeTab.contentType)) {
    return null
  }
  return { tabType: activeTab.contentType, fileId: activeTab.entityId }
}

export function resolveActiveStatusEditorFile(
  state: LspSurfaceEligibilityState,
  floatingFocused: boolean
): { tabType: string; file: OpenFile } | null {
  const selection = floatingFocused
    ? resolveFloatingActiveEditorSelection(state)
    : ACTIVE_LSP_EDITOR_TAB_TYPES.has(state.activeTabType) && state.activeFileId
      ? { tabType: state.activeTabType, fileId: state.activeFileId }
      : null
  if (!selection) {
    return null
  }
  const candidate = firstOpenFileById(state.openFiles, selection.fileId)
  const file =
    candidate?.mode === 'conflict-review'
      ? candidate.conflictReview?.selectedFileId
        ? firstOpenFileById(state.openFiles, candidate.conflictReview.selectedFileId)
        : undefined
      : candidate
  if (
    !file ||
    !file.filePath ||
    file.isUntitled ||
    (file.mode !== 'edit' && file.mode !== 'diff')
  ) {
    return null
  }
  return { tabType: selection.tabType, file }
}

export function isFloatingWorkspaceEditorFocused(
  state: LspSurfaceEligibilityState,
  floatingTerminalOpen: boolean
): boolean {
  return (
    floatingTerminalOpen &&
    Boolean(
      state.keybindingSnapshot &&
      selectFloatingWorkspaceShortcutsActive({ keybindingSnapshot: state.keybindingSnapshot })
    )
  )
}

export function collectFloatingWorkspaceMemoInputs(
  state: LspSurfaceEligibilityState,
  floatingFocused: boolean
): readonly [unknown, unknown, unknown, unknown] {
  if (!floatingFocused) {
    return [undefined, undefined, undefined, undefined]
  }
  return [
    state.unifiedTabsByWorktree?.[FLOATING_TERMINAL_WORKTREE_ID],
    state.groupsByWorktree?.[FLOATING_TERMINAL_WORKTREE_ID],
    state.activeGroupIdByWorktree?.[FLOATING_TERMINAL_WORKTREE_ID],
    state.activeFileIdByWorktree?.[FLOATING_TERMINAL_WORKTREE_ID]
  ]
}

export function isNonSourceRichPreviewActive(
  state: LspSurfaceEligibilityState,
  file: OpenFile,
  detectedLanguage: string
): boolean {
  if ((file.mode !== 'edit' && file.mode !== 'diff') || file.readOnly === true) {
    return false
  }
  if (file.mode === 'edit' && state.editorViewMode?.[file.id] === 'changes') {
    return false
  }
  const viewerLanguage = getEditorViewLanguage(file.filePath, detectedLanguage)
  const modes = getMarkdownViewModes({
    language: viewerLanguage,
    mode: file.mode,
    diffSource: file.diffSource
  })
  if (modes.length === 0) {
    return false
  }
  const stored = state.markdownViewMode?.[file.id]
  const effectiveMode =
    stored !== undefined && modes.includes(stored)
      ? stored
      : getDefaultMarkdownViewMode(
          { language: viewerLanguage, mode: file.mode, diffSource: file.diffSource },
          state.settings?.markdownDefaultViewMode
        )
  return effectiveMode !== 'source'
}
