import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'
import { getActiveSidebarWorkspaceId } from '../../../../shared/workspace/identity/workspace-scope'
import { selectWorktreeCreationSurfaceShown } from '@/lib/workspace/creation/worktree-creation-surface'
import { ownWorkspaceEntries } from '@/lib/workspace/ownership/own-workspace-entries'
import { resolveInlineChatCanonicalHostId } from '@/runtime/inline-chat/inline-chat-rpc-target'
import type { InlineChatRememberedFileWindow } from '@/store/slices/inline-chat/store-types'
import type { FocusedInlineChatEditorState } from '@/store/slices/inline-chat/inline-chat-store-field-lists'
import { selectActiveTabForWorktree } from '@/store/slices/tabs/active-tab-selection'
import type { AppState } from '@/store/types'

export function focusedInlineChatEditor(state: FocusedInlineChatEditorState) {
  const workspace = getActiveSidebarWorkspaceId(state.activeWorkspaceKey, state.activeWorktreeId)
  if (!workspace || state.activeView !== 'terminal' || selectWorktreeCreationSurfaceShown(state)) {
    return null
  }
  const tab = selectActiveTabForWorktree(state, workspace)
  const editorTab = tab?.contentType === 'editor' || tab?.contentType === 'diff'
  const standalone =
    !tab && state.activeTabType === 'editor' && !state.groupsByWorktree[workspace]?.length
  return {
    fileId: editorTab ? tab.entityId : standalone ? state.activeFileId : null,
    tabId: tab?.id,
    workspace: tab?.worktreeId ?? workspace,
    host: tab?.executionHostId ?? state.activeWorkspaceExecutionHostId
  }
}

export function inlineChatTabWorkspaceId(
  win: Pick<InlineChatRememberedFileWindow, 'worktreeId' | 'tabWorkspaceId' | 'rememberedOwner'>
): string {
  return win.rememberedOwner?.tabWorkspaceId ?? win.tabWorkspaceId ?? win.worktreeId
}

export function resolveInlineChatTabWorkspaceId(
  state: AppState,
  fileId: string | null,
  hostId: ExecutionHostId,
  worktreeId: string,
  viewStateId?: string | null
): string | undefined {
  if (!fileId) {
    return undefined
  }
  const openFile = state.openFiles.find(
    (entry) => entry.id === fileId && entry.worktreeId === worktreeId
  )
  if (!openFile) {
    return undefined
  }
  const tabMatchesHost = (tabHost: ExecutionHostId | null | undefined): boolean =>
    !tabHost || resolveInlineChatCanonicalHostId(tabHost) === hostId
  const front = focusedInlineChatEditor(state)
  if (
    front &&
    front.fileId === fileId &&
    (!viewStateId || !front.tabId || front.tabId === viewStateId) &&
    tabMatchesHost(front.host)
  ) {
    const hasFrontTab =
      !front.tabId ||
      state.unifiedTabsByWorktree[front.workspace]?.some(
        (tab) =>
          tab.id === front.tabId && tab.entityId === fileId && tabMatchesHost(tab.executionHostId)
      ) === true
    if (hasFrontTab) {
      return front.workspace !== worktreeId ? front.workspace : undefined
    }
  }
  const matchingWorkspaces = new Set<string>()
  for (const [workspaceId, tabs] of ownWorkspaceEntries(state.unifiedTabsByWorktree)) {
    if (
      tabs?.some(
        (tab) =>
          tab.entityId === fileId &&
          (!viewStateId || tab.id === viewStateId) &&
          tabMatchesHost(tab.executionHostId)
      )
    ) {
      matchingWorkspaces.add(workspaceId)
    }
  }
  if (matchingWorkspaces.size === 1) {
    const [workspaceId] = matchingWorkspaces
    return workspaceId !== worktreeId ? workspaceId : undefined
  }
  return undefined
}

export function hasInlineChatFile(
  state: AppState,
  fileId: string,
  win: InlineChatRememberedFileWindow
): boolean {
  const tabId = win.rememberedOwner?.editorTabId
  const tabWorkspaceId = inlineChatTabWorkspaceId(win)
  return (
    (!tabId ||
      state.unifiedTabsByWorktree[tabWorkspaceId]?.some(
        (tab) =>
          tab.id === tabId &&
          tab.entityId === fileId &&
          (!tab.executionHostId ||
            resolveInlineChatCanonicalHostId(tab.executionHostId) === win.hostId)
      ) === true) &&
    state.openFiles.some((file) => file.id === fileId && file.worktreeId === win.worktreeId)
  )
}

export function isInlineChatFrontOwner(
  front: ReturnType<typeof focusedInlineChatEditor>,
  win: InlineChatRememberedFileWindow,
  fileId: string
): boolean {
  return (
    front?.fileId === fileId &&
    (!win.rememberedOwner?.editorTabId || win.rememberedOwner.editorTabId === front.tabId) &&
    front.workspace === inlineChatTabWorkspaceId(win) &&
    (!front.host || resolveInlineChatCanonicalHostId(front.host) === win.hostId)
  )
}
