import { useAppStore } from '@/store'
import type { AppState } from '@/store/types'
import {
  readLiveRuntimePaneTitlesRecord,
  readLiveTerminalTabTitle
} from '@/store/keyed-subscriptions/live-tab-title-store'
import { getIndexedRepoMap } from '@/store/repos/repository-catalog-index'
import { readRuntimeStatuses } from '@/store/slices/runtime-status/views/runtime-status-owner'
import { readActivityThread } from '@/components/activity/threads/activity-thread-change-feed'
import { activityLiveAgentState } from '@/components/activity/events/activity-event-state'
import { detectAgentSendTitleStatus } from '@/lib/agent-session/messaging/agent-send-title-status'
import { deriveNotesSendAgentTargets } from '@/lib/agent-session/messaging/notes-send-agent-targets'
import {
  resolveWorktreeBranchLabel,
  resolveWorktreeDisplayName
} from '@/lib/workspace/display/worktree-default-display-name'
import { teammateViewOperationRoute } from '@/lib/workspace/ownership/fixed-workspace-operation-route'
import { selectSendApprovalGuardEnvironmentIds } from '@/runtime/hosts/capabilities/send-approval-guard-hosts'
import type { StructuredChatTabNames } from '@/runtime/native-chat/naming/structured-chat-tab-name'
import { formatAgentTypeLabel } from '../../../shared/agent-status/presentation/agent-type-label'
import { getRepoExecutionHostId } from '../../../shared/execution-host/execution-host'
import type {
  GlobalAgentActivityState,
  GlobalAgentTargetRecord
} from '../../../shared/multi-window/global-agent-directory-types'
import type { OrcaWindowId } from '../../../shared/multi-window/window-descriptor-types'
import { resolveRuntimePaneTitleLeafResolution } from '../../../shared/workspace-layout/terminal-topology/runtime-pane-title-leaf-id'

type StatusEntry = ReturnType<AppState['agentStatusByPaneKey']['get']>

const toLiveState = (s: string | null | undefined): GlobalAgentActivityState | null =>
  s === 'blocked' || s === 'waiting' ? s : s === 'working' || s === 'monitoring' ? 'working' : null

function resolveTerminalLeafLiveTitle(
  layout: AppState['terminalLayoutsByTabId'][string] | undefined,
  paneTitles: Record<number, string> | undefined,
  leafId: string,
  tabTitle: string
): string | null {
  const resolution = resolveRuntimePaneTitleLeafResolution(layout, paneTitles, leafId)
  if (resolution.title !== null) {
    return resolution.title
  }
  // Tab title belongs only to single-leaf tabs or the active split pane when no pane has its own OSC title.
  const canUseTabTitle =
    !resolution.hasAnyPaneTitle &&
    (!layout?.root || layout.root.type === 'leaf' || layout.activeLeafId === leafId)
  return canUseTabTitle ? tabTitle : null
}

function resolveTargetActivityState(args: {
  disabledReason: string | undefined
  entry: StatusEntry
  threadState: string | null | undefined
  terminalLiveTitle: string | null
  now: number
}): GlobalAgentActivityState {
  const { disabledReason, entry, threadState, terminalLiveTitle, now } = args
  if (disabledReason === 'Terminal is no longer available') {
    return 'exited'
  }
  const live =
    toLiveState(threadState) ??
    toLiveState(
      entry?.state === 'working' ? activityLiveAgentState(entry, now, true) : entry?.state
    )
  if (live) {
    return live
  }
  // Only terminal targets use terminal OSC title heuristics; structured chats never pass a terminalLiveTitle.
  const titleStatus =
    terminalLiveTitle !== null ? detectAgentSendTitleStatus(terminalLiveTitle) : null
  if (disabledReason === 'Agent needs permission' || titleStatus === 'permission') {
    return 'blocked'
  }
  if (titleStatus === 'working') {
    return 'working'
  }
  return disabledReason === 'Agent may be waiting for approval' ? 'waiting' : 'idle'
}

export function buildWorkspaceAgentTargets(
  state: AppState,
  worktreeId: string,
  hostWindowId: OrcaWindowId,
  chatNames: StructuredChatTabNames,
  now: number,
  sendApprovalGuardEnvironmentIds: ReadonlySet<string> = selectSendApprovalGuardEnvironmentIds(
    readRuntimeStatuses()
  )
): GlobalAgentTargetRecord[] {
  if (teammateViewOperationRoute(worktreeId) !== null) {
    return []
  }
  const paneTitles = readLiveRuntimePaneTitlesRecord(state.runtimePaneTitlesByTabId, useAppStore)
  const rawTabs = state.tabsByWorktree[worktreeId]
  const tabTitleOf = (id: string, title: string) => readLiveTerminalTabTitle(id, title, useAppStore)
  const tabsByWorktree = rawTabs?.some((t) => tabTitleOf(t.id, t.title) !== t.title)
    ? { [worktreeId]: rawTabs.map((t) => ({ ...t, title: tabTitleOf(t.id, t.title) })) }
    : state.tabsByWorktree
  const notesTargets = deriveNotesSendAgentTargets(
    {
      agentStatusByPaneKey: state.agentStatusByPaneKey,
      tabsByWorktree,
      unifiedTabsByWorktree: state.unifiedTabsByWorktree,
      terminalLayoutsByTabId: state.terminalLayoutsByTabId,
      ptyIdsByTabId: state.ptyIdsByTabId,
      runtimePaneTitlesByTabId: paneTitles,
      sendApprovalGuardEnvironmentIds
    },
    worktreeId,
    chatNames
  )
  if (notesTargets.length === 0) {
    return []
  }
  const head = readActivityThread('all', notesTargets[0].paneKey)
  const wt = head?.worktree ?? state.getKnownWorktreeById(worktreeId)
  const branchName = wt ? resolveWorktreeBranchLabel(wt).trim() || null : null
  const workspaceLabel = (wt && resolveWorktreeDisplayName(wt)) || branchName || worktreeId
  const repo = head?.repo ?? (wt ? getIndexedRepoMap(state.repos).get(wt.repoId) : null) ?? null
  const executionHostId =
    (wt && 'hostId' in wt && typeof wt.hostId === 'string' && wt.hostId) ||
    (repo ? getRepoExecutionHostId(repo) : null)
  const worktreeActivityAt =
    wt && 'lastActivityAt' in wt && typeof wt.lastActivityAt === 'number' ? wt.lastActivityAt : 0

  return notesTargets.map((target) => {
    const thread = readActivityThread('all', target.paneKey)
    const entry = state.agentStatusByPaneKey.get(target.paneKey)
    const msg = target.messageTarget
    const isTerminal = msg.kind === 'terminal'
    const tabTitle = isTerminal ? tabTitleOf(target.tabId, target.tabTitle) : target.tabTitle
    const terminalLiveTitle =
      msg.kind === 'terminal'
        ? resolveTerminalLeafLiveTitle(
            state.terminalLayoutsByTabId[target.tabId],
            paneTitles[target.tabId],
            msg.leafId,
            tabTitle
          )
        : null
    const agentId = target.agentType || thread?.agentType || entry?.agentType || 'unknown'
    const lastActiveAt = entry?.updatedAt ?? thread?.latestTimestamp ?? worktreeActivityAt
    return {
      targetKey: `${hostWindowId}:${target.paneKey}`,
      hostWindowId,
      worktreeId,
      workspaceLabel,
      branchName,
      executionHostId,
      kind: isTerminal ? 'tui-terminal' : 'structured-chat',
      agentId,
      displayTitle: thread?.paneTitle.trim() || tabTitle.trim() || formatAgentTypeLabel(agentId),
      tabId: target.tabId,
      paneId: msg.kind === 'terminal' ? msg.leafId : null,
      sessionId: msg.kind === 'structured-session' ? msg.sessionId : null,
      activityState: resolveTargetActivityState({
        disabledReason: target.disabledReason,
        entry,
        threadState: thread?.currentAgentState,
        terminalLiveTitle,
        now
      }),
      inputBlockedReason: target.disabledReason ?? null,
      lastActiveAt: Number.isFinite(lastActiveAt) && lastActiveAt >= 0 ? lastActiveAt : 0
    }
  })
}
