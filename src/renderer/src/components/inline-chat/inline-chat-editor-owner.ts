import { getActiveSidebarWorkspaceId } from '../../../../shared/workspace/identity/workspace-scope'
import { selectWorktreeCreationSurfaceShown } from '@/lib/workspace/creation/worktree-creation-surface'
import { resolveInlineChatCanonicalHostId } from '@/runtime/inline-chat/inline-chat-rpc-target'
import type { InlineChatRememberedFileWindow } from '@/store/slices/inline-chat/inline-chat-store-types'
import { selectActiveTabForWorktree } from '@/store/slices/tabs/active-tab-selection'
import type { AppState } from '@/store/types'

export function focusedInlineChatEditor(state: AppState) {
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

export function hasInlineChatFile(
  state: AppState,
  fileId: string,
  win: InlineChatRememberedFileWindow
): boolean {
  const tabId = win.rememberedOwner?.editorTabId
  return (
    (!tabId ||
      state.unifiedTabsByWorktree[win.worktreeId]?.some(
        (tab) => tab.id === tabId && tab.entityId === fileId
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
    front.workspace === win.worktreeId &&
    (!front.host || resolveInlineChatCanonicalHostId(front.host) === win.hostId)
  )
}
