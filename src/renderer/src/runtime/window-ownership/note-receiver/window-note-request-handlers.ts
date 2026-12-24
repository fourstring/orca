import { isStructuredTab } from '../../../../../shared/agent-session/view/structured-agent-session-tab'
import {
  windowRequestSchema,
  type WindowReply,
  type WindowRequestHandlers
} from '../../../../../shared/window-ownership/window-request'
import type { Tab } from '../../../../../shared/workspace-layout/tab-groups/tab-types'
import {
  deriveNotesSendAgentTargets,
  type NotesSendAgentTarget,
  type NotesSendAgentTargetState
} from '@/lib/agent-session/messaging/notes-send-agent-targets'
import { selectSendApprovalGuardEnvironmentIds } from '@/runtime/hosts/capabilities/send-approval-guard-hosts'
import {
  resolveStructuredChatTabName,
  type StructuredChatTabName
} from '@/runtime/native-chat/naming/structured-chat-tab-name'
import { useAppStore } from '@/store/index'
import { readAppRuntimeStatuses } from '@/store/slices/runtime-status/views/app-runtime-status-binding'
import type { AppState } from '@/store/types'
import { formatDeliveredNotesPrompt } from '../note-source/note-source-batch'
import { buildBoundedNoteCandidatesReply } from './window-note-receiver-candidates'
import { deliverNotesToChatTarget } from './window-note-receiver-chat'
import { buildChatNoteCandidates } from './window-note-receiver-chat-eligibility'
import {
  hasVerifiedIncarnationGuardCapability,
  refused,
  resolveOwnedWindowShare
} from './window-note-receiver-context'
import { selectOwnedWindowTabs, type OwnedWindowTabsSnapshot } from './window-note-receiver-tabs'
import { deliverNotesToTerminalTarget } from './window-note-receiver-terminal'
import { listLiveTerminalNoteCandidates } from './window-note-receiver-terminal-list'

function deriveOwnedNotesTargets(
  state: AppState,
  workspaceKey: string,
  ownedTabs: OwnedWindowTabsSnapshot,
  includeGuardedSplitPanes = false
): NotesSendAgentTarget[] {
  const chatNames = new Map<Tab, StructuredChatTabName>()
  for (const tab of ownedTabs.ownedUnifiedTabs) {
    if (isStructuredTab(tab)) {
      chatNames.set(tab, resolveStructuredChatTabName(tab, state))
    }
  }
  const tabsByWorktree = { [workspaceKey]: [...ownedTabs.ownedTerminalTabs] }
  const unifiedTabsByWorktree = { [workspaceKey]: [...ownedTabs.ownedUnifiedTabs] }
  const filteredState: NotesSendAgentTargetState = {
    agentStatusByPaneKey: state.agentStatusByPaneKey,
    tabsByWorktree,
    unifiedTabsByWorktree,
    terminalLayoutsByTabId: state.terminalLayoutsByTabId,
    ptyIdsByTabId: state.ptyIdsByTabId,
    runtimePaneTitlesByTabId: state.runtimePaneTitlesByTabId,
    sendApprovalGuardEnvironmentIds: selectSendApprovalGuardEnvironmentIds(readAppRuntimeStatuses())
  }
  return deriveNotesSendAgentTargets(filteredState, workspaceKey, chatNames, {
    includeGuardedSplitPanes
  })
}

/** Target-window handlers for WP6 cross-window Review Notes discovery and guarded delivery. */
export function createWindowNoteRequestHandlers(
  isInstalled: () => boolean
): Required<Pick<WindowRequestHandlers, 'listNoteTargets' | 'deliverNotes'>> {
  return {
    listNoteTargets: async (delivery): Promise<WindowReply['result']> => {
      const { request, expiresAt } = delivery
      const parsed = windowRequestSchema.safeParse(request)
      if (!parsed.success || parsed.data.op !== 'listNoteTargets') {
        return refused('invalid_request')
      }
      const initialState = useAppStore.getState()
      const initialShare = resolveOwnedWindowShare(
        initialState,
        request.display,
        isInstalled,
        expiresAt
      )
      if (!initialShare.ok) {
        return refused(initialShare.refusal)
      }
      const initialTabs = selectOwnedWindowTabs(initialState, request.display)
      if (initialTabs.hasAmbiguousGroups) {
        return refused('ambiguous_group')
      }
      const initialDerived = deriveOwnedNotesTargets(
        initialState,
        request.display.workspaceKey,
        initialTabs,
        request.display.server !== undefined &&
          hasVerifiedIncarnationGuardCapability(
            initialShare.share.runtimeTarget,
            request.display.server
          )
      )
      const derivedTerminalTargets = initialDerived.filter(
        (target) => target.messageTarget.kind === 'terminal'
      )
      const terminalResult = await listLiveTerminalNoteCandidates(
        delivery,
        initialShare.share,
        derivedTerminalTargets,
        isInstalled
      )
      if (!terminalResult.ok) {
        return refused(terminalResult.refusal)
      }
      const latestState = useAppStore.getState()
      const latestShare = resolveOwnedWindowShare(
        latestState,
        request.display,
        isInstalled,
        expiresAt,
        { expectedRegistration: initialShare.share.registration }
      )
      if (!latestShare.ok) {
        return refused(latestShare.refusal)
      }
      const latestTabs = selectOwnedWindowTabs(latestState, request.display)
      if (latestTabs.hasAmbiguousGroups) {
        return refused('ambiguous_group')
      }
      const latestDerived = deriveOwnedNotesTargets(
        latestState,
        request.display.workspaceKey,
        latestTabs
      )
      const chatCandidates = buildChatNoteCandidates(
        latestState,
        request.display,
        latestTabs,
        latestDerived
      )
      return buildBoundedNoteCandidatesReply(delivery.attempt, [
        ...chatCandidates,
        ...terminalResult.candidates
      ])
    },
    deliverNotes: async (delivery): Promise<WindowReply['result']> => {
      const { request, expiresAt } = delivery
      if (!isInstalled()) {
        return refused('cancelled')
      }
      if (!Number.isFinite(expiresAt) || Date.now() >= expiresAt) {
        return refused('timeout')
      }
      const parsed = windowRequestSchema.safeParse(request)
      if (!parsed.success || parsed.data.op !== 'deliverNotes') {
        return refused('invalid_request')
      }
      const prompt = formatDeliveredNotesPrompt({
        notes: request.notes,
        format: request.format,
        fallbackExcerpts: request.fallbackExcerpts
      })
      if (!prompt.trim()) {
        return refused('invalid_request')
      }
      if (request.target.kind === 'agent-session') {
        return deliverNotesToChatTarget(delivery, prompt, isInstalled)
      }
      return deliverNotesToTerminalTarget(delivery, prompt, isInstalled)
    }
  }
}
