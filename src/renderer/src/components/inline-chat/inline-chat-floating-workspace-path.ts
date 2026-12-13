import { createStructuredAgentSessionOperationId } from '../../../../shared/agent-session/lifecycle/operations/structured-agent-session-mutation'
import { createNonSecureContextUuid } from '../../../../shared/identifiers/non-secure-context-uuid'
import { isWorktreeRetiredByRemoval } from '../../../../shared/worktree/removal/removal-visibility'
import {
  canonicalHostIdForKnownWorktree,
  resolveVerifiedInlineChatHostId
} from '@/components/editor/agent-selection/inline-chat-selection-host-verification'
import {
  normalizeInlineChatWorktreeSelector,
  resolveInlineChatRpcTarget
} from '@/runtime/inline-chat/inline-chat-rpc-target'
import { useAppStore } from '@/store'
import type {
  InlineChatFloatingWindowState,
  InlineChatRememberedFileWindow
} from '@/store/slices/inline-chat/inline-chat-store-types'
import type { AppState } from '@/store/types'

export function inlineChatOperationId(): string {
  return createStructuredAgentSessionOperationId(createNonSecureContextUuid)
}

export function isInlineChatCurrent(win: InlineChatFloatingWindowState): boolean {
  const state = useAppStore.getState()
  const active = state.inlineChatFloatingWindow
  return (
    active !== null &&
    win.fileId === active.fileId &&
    win.composerId === active.composerId &&
    inlineChatBoundaryKey(active) === inlineChatBoundaryKey(win) &&
    inlineChatWorkspacePath(state, active) !== null
  )
}

export function inlineChatBoundaryKey(win: InlineChatRememberedFileWindow): string {
  return JSON.stringify([
    win.hostId,
    win.worktree,
    win.mode,
    win.mode === 'thread' && Boolean(win.historyOnly),
    win.mode === 'draft' ? win.draftId : win.sessionId
  ])
}

export function inlineChatWorkspacePath(
  state: AppState,
  win: InlineChatFloatingWindowState
): string | null {
  const target = resolveInlineChatRpcTarget(win.hostId)
  if (!target || normalizeInlineChatWorktreeSelector(win.worktreeId) !== win.worktree) {
    return null
  }
  const file =
    win.fileId === null
      ? null
      : state.openFiles.find(
          (entry) => entry.id === win.fileId && entry.worktreeId === win.worktreeId
        )
  if (win.fileId !== null && !file) {
    return null
  }
  const host = resolveVerifiedInlineChatHostId(
    state,
    win.worktreeId,
    file ?? {
      runtimeEnvironmentId: target.kind === 'environment' ? target.environmentId : null
    }
  )
  if (host !== win.hostId) {
    return null
  }
  const workspace = state.getKnownWorktreeById(win.worktreeId, host)
  return workspace &&
    canonicalHostIdForKnownWorktree(workspace) === host &&
    !isWorktreeRetiredByRemoval(workspace)
    ? workspace.path || null
    : null
}
