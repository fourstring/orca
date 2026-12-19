import { toast } from 'sonner'
import { translate } from '@/i18n/i18n'
import type { ManagedPane } from '@/lib/pane-manager/pane-manager-types'
import {
  deriveNotesSendAgentTargets,
  type NotesSendAgentTarget
} from '@/lib/agent-session/messaging/notes-send-agent-targets'
import { agentSendDisabledReasonLabel } from '@/lib/agent-session/messaging/agent-send-disabled-reason-label'
import { activeAgentNotesSendFailureMessage } from '@/lib/agent-session/messaging/terminal/active-agent-note-send-result'
import { addQuoteToAgent } from '@/components/native-chat/selection-quotes/native-chat-workspace-selection'
import { getStructuredChatTabNames } from '@/runtime/native-chat/naming/structured-chat-name-observation'
import { useAppStore } from '@/store/index'
import {
  readLiveRuntimePaneTitlesRecord,
  readLiveTerminalTabTitle
} from '@/store/keyed-subscriptions/live-tab-title-store'
import type { AppState } from '@/store/types'
import { makePaneKey } from '../../../../../shared/workspace-layout/stable-pane-id'
import { isStructuredTab } from '../../../../../shared/agent-session/view/structured-agent-session-tab'
import { stripHiddenPromptCharacters } from '../../../../../shared/text/prompt-hidden-characters'

export type TerminalCurrentChatTargetState = Pick<
  AppState,
  | 'agentStatusByPaneKey'
  | 'tabsByWorktree'
  | 'unifiedTabsByWorktree'
  | 'groupsByWorktree'
  | 'activeGroupIdByWorktree'
  | 'terminalLayoutsByTabId'
  | 'ptyIdsByTabId'
  | 'runtimePaneTitlesByTabId'
>

export type TerminalAddToCurrentChatAction = {
  label?: string
  disabledReason?: string
  onSelect: () => void
}

function pickPreferredTarget(
  candidates: readonly NotesSendAgentTarget[]
): NotesSendAgentTarget | null {
  return candidates.find((candidate) => candidate.status === 'eligible') ?? candidates[0] ?? null
}

function findTargetForUnifiedTabId(
  state: TerminalCurrentChatTargetState,
  targets: readonly NotesSendAgentTarget[],
  targetWorktreeId: string,
  unifiedTabId: string
): NotesSendAgentTarget | null {
  const tab = (state.unifiedTabsByWorktree[targetWorktreeId] ?? []).find(
    (candidate) => candidate.id === unifiedTabId
  )
  if (!tab) {
    return null
  }
  if (isStructuredTab(tab)) {
    return (
      targets.find(
        (candidate) =>
          candidate.tabId === tab.id ||
          (candidate.messageTarget.kind === 'structured-session' &&
            candidate.messageTarget.sessionId === tab.entityId)
      ) ?? null
    )
  }
  if (tab.contentType === 'terminal') {
    const layout = state.terminalLayoutsByTabId[tab.entityId]
    const preferredLeafIds = [layout?.chatLeafId, layout?.activeLeafId].filter(
      (leafId): leafId is string => typeof leafId === 'string' && leafId.length > 0
    )
    for (const leafId of preferredLeafIds) {
      const exact = targets.find(
        (candidate) => candidate.paneKey === makePaneKey(tab.entityId, leafId)
      )
      if (exact) {
        return exact
      }
    }
    return pickPreferredTarget(targets.filter((candidate) => candidate.tabId === tab.entityId))
  }
  return null
}

/** Resolves the best "current chat" target for a terminal pane: itself, its tab's chat, a visible split chat, then the workspace's most recent chat. */
export function resolveCurrentChatTargetForTerminalPane(
  state: TerminalCurrentChatTargetState,
  options: {
    paneLeafId: string | null
    tabId: string
    sourceWorktreeId: string
    targetWorktreeId: string
  },
  chatNames = getStructuredChatTabNames()
): NotesSendAgentTarget | null {
  const { paneLeafId, tabId, sourceWorktreeId, targetWorktreeId } = options
  const targets = deriveNotesSendAgentTargets(state, targetWorktreeId, chatNames)
  if (targets.length === 0) {
    return null
  }

  if (sourceWorktreeId === targetWorktreeId) {
    if (paneLeafId) {
      const samePaneKey = makePaneKey(tabId, paneLeafId)
      const samePaneTarget = targets.find((candidate) => candidate.paneKey === samePaneKey)
      if (samePaneTarget) {
        return samePaneTarget
      }
    }

    const layout = state.terminalLayoutsByTabId[tabId]
    if (layout?.chatLeafId) {
      const sameTabChatTarget = targets.find(
        (candidate) => candidate.paneKey === makePaneKey(tabId, layout.chatLeafId!)
      )
      if (sameTabChatTarget) {
        return sameTabChatTarget
      }
    }
    const sameTabTarget = pickPreferredTarget(
      targets.filter((candidate) => candidate.tabId === tabId)
    )
    if (sameTabTarget) {
      return sameTabTarget
    }
  }

  const groups = state.groupsByWorktree[targetWorktreeId] ?? []
  const activeGroupId = state.activeGroupIdByWorktree[targetWorktreeId]
  const orderedGroups = activeGroupId
    ? [
        ...groups.filter((group) => group.id === activeGroupId),
        ...groups.filter((group) => group.id !== activeGroupId)
      ]
    : groups

  const visibleCandidates: NotesSendAgentTarget[] = []
  for (const group of orderedGroups) {
    if (!group.activeTabId) {
      continue
    }
    const match = findTargetForUnifiedTabId(state, targets, targetWorktreeId, group.activeTabId)
    if (match) {
      visibleCandidates.push(match)
    }
  }
  const visibleTarget = pickPreferredTarget(visibleCandidates)
  if (visibleTarget) {
    return visibleTarget
  }

  const recentCandidates: NotesSendAgentTarget[] = []
  const seenPaneKeys = new Set<string>()
  for (const group of orderedGroups) {
    const recentIds = group.recentTabIds ?? []
    for (let index = recentIds.length - 1; index >= 0; index -= 1) {
      const match = findTargetForUnifiedTabId(state, targets, targetWorktreeId, recentIds[index])
      if (match && !seenPaneKeys.has(match.paneKey)) {
        seenPaneKeys.add(match.paneKey)
        recentCandidates.push(match)
      }
    }
  }
  const recentTarget = pickPreferredTarget(recentCandidates)
  if (recentTarget) {
    return recentTarget
  }

  return pickPreferredTarget(targets)
}

function readLiveCurrentChatTargetState(worktreeId: string): TerminalCurrentChatTargetState {
  const state = useAppStore.getState()
  const rawTabs = state.tabsByWorktree[worktreeId]
  const tabTitleOf = (id: string, title: string) => readLiveTerminalTabTitle(id, title)
  const tabsByWorktree = rawTabs?.some((tab) => tabTitleOf(tab.id, tab.title) !== tab.title)
    ? {
        ...state.tabsByWorktree,
        [worktreeId]: rawTabs.map((tab) => ({ ...tab, title: tabTitleOf(tab.id, tab.title) }))
      }
    : state.tabsByWorktree
  return {
    agentStatusByPaneKey: state.agentStatusByPaneKey,
    tabsByWorktree,
    unifiedTabsByWorktree: state.unifiedTabsByWorktree,
    groupsByWorktree: state.groupsByWorktree,
    activeGroupIdByWorktree: state.activeGroupIdByWorktree,
    terminalLayoutsByTabId: state.terminalLayoutsByTabId,
    ptyIdsByTabId: state.ptyIdsByTabId,
    runtimePaneTitlesByTabId: readLiveRuntimePaneTitlesRecord(state.runtimePaneTitlesByTabId)
  }
}

function deliverSelectionToCurrentChatTarget(
  worktreeId: string,
  target: NotesSendAgentTarget,
  quote: string
): void {
  const freshTarget = deriveNotesSendAgentTargets(
    readLiveCurrentChatTargetState(worktreeId),
    worktreeId,
    getStructuredChatTabNames()
  ).find((candidate) => candidate.paneKey === target.paneKey)

  if (!freshTarget) {
    toast.message(
      target.messageTarget.kind === 'terminal'
        ? translate(
            'auto.components.editor.ReviewNotesSendMenu.terminalGone',
            'Terminal is no longer available'
          )
        : translate('auto.components.editor.ReviewNotesSendMenu.chatGone', 'Chat is no longer open')
    )
    return
  }
  if (freshTarget.status !== 'eligible') {
    toast.message(
      freshTarget.disabledReason
        ? agentSendDisabledReasonLabel(freshTarget.disabledReason)
        : translate('auto.components.editor.ReviewNotesSendMenu.chatGone', 'Chat is no longer open')
    )
    return
  }

  const sanitizedQuote = stripHiddenPromptCharacters(quote).text
  if (!sanitizedQuote.trim()) {
    return
  }
  void addQuoteToAgent(worktreeId, freshTarget.messageTarget, sanitizedQuote).then((result) => {
    if (result.status !== 'sent') {
      toast.info(
        activeAgentNotesSendFailureMessage(result.status, {
          explicitTarget: true,
          subject: 'selection'
        })
      )
    }
  })
}

export function resolveTerminalMenuAddToCurrentChat(options: {
  pane: ManagedPane | null
  tabId: string
  worktreeId: string
  targetWorktreeId: string
  quote: string
}): TerminalAddToCurrentChatAction | null {
  const state = readLiveCurrentChatTargetState(options.targetWorktreeId)
  const target = resolveCurrentChatTargetForTerminalPane(state, {
    paneLeafId: options.pane?.leafId ?? null,
    tabId: options.tabId,
    sourceWorktreeId: options.worktreeId,
    targetWorktreeId: options.targetWorktreeId
  })
  if (!target) {
    return null
  }
  const disabledReason =
    target.status === 'disabled'
      ? target.disabledReason
        ? agentSendDisabledReasonLabel(target.disabledReason)
        : translate('auto.components.editor.ReviewNotesSendMenu.chatGone', 'Chat is no longer open')
      : undefined
  return {
    ...(target.tabTitle.trim() ? { label: target.tabTitle.trim() } : {}),
    ...(disabledReason ? { disabledReason } : {}),
    onSelect: () =>
      deliverSelectionToCurrentChatTarget(options.targetWorktreeId, target, options.quote)
  }
}
