import { isAgentSessionConversationName } from '../../../../../shared/agent-session/conversation-naming/agent-session-conversation-name'
import { isFinalAgentSessionReadRefusal } from '../../../../../shared/agent-session/failures/structured-agent-session-read-refusal'
import { pendingPromptsAllUnanswerableHere } from '../../../../../shared/agent-session/requests/prompts/agent-session-approval-subject'
import { pendingStructuredSessionPrompts } from '../../../../../shared/agent-session/view/structured-agent-session-message-projection'
import { chatPaneKey } from '../../../../../shared/agent-session/view/structured-agent-session-projection'
import { isStructuredTab } from '../../../../../shared/agent-session/view/structured-agent-session-tab'
import type { AgentStatusEntry } from '../../../../../shared/agent-status/contracts/agent-status-types'
import { formatAgentTypeLabel } from '../../../../../shared/agent-status/presentation/agent-type-label'
import type { RuntimeClientTarget } from '../../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import type {
  NoteCandidate,
  WindowReplyRefusal
} from '../../../../../shared/window-ownership/window-request'
import type { Tab } from '../../../../../shared/workspace-layout/tab-groups/tab-types'
import { findBotByWorkspace } from '@/components/bots/bot-workspace'
import { nativeChatHostOutageKind } from '@/components/native-chat/host-access/native-chat-host-outage-latch'
import { guardedSendPairingId } from '@/components/native-chat/session/structured/delivery/structured-agent-session-guarded-send'
import { structuredAgentSessionSendsHeld } from '@/components/native-chat/session/structured/delivery/structured-agent-session-pending-sends'
import { findStructuredAgentSessionReadOwner } from '@/components/native-chat/session/structured/read/structured-agent-session-read-owner-registry'
import { structuredAgentSessionLaunchHasRetainedInput } from '@/lib/agent-session/launch/structured-agent-session-launch-input'
import { getStructuredAgentSessionLaunchLifecycle } from '@/lib/agent-session/launch/structured-agent-session-launch-registry'
import type { NotesSendAgentTarget } from '@/lib/agent-session/messaging/notes-send-agent-targets'
import { readBots, readBotsEnabled } from '@/lib/bot-catalog'
import { runtimeHostConnectionStateForEntry } from '@/runtime/hosts/connections/runtime-host-connection-state'
import {
  executionHostIdForStructuredTarget,
  structuredAgentSessionTargetForTab
} from '@/runtime/native-chat/session-ownership/structured-agent-session-owner'
import { getStructuredAgentSessionStatusFeed } from '@/runtime/native-chat/status/structured-agent-session-status-feed'
import { readAppRuntimeStatuses } from '@/store/slices/runtime-status/views/app-runtime-status-binding'
import type { AppState } from '@/store/types'
import type { NoteOwnerDisplay } from '../note-source/note-source-display'
import {
  deriveCandidateDotState,
  sanitizeSafeDisplayLabel
} from './window-note-receiver-candidates'
import { resolveWorkspaceWriteDisabledReason } from './window-note-receiver-context'
import type { OwnedWindowTabsSnapshot } from './window-note-receiver-tabs'

export type ChatEligibility =
  | { readonly eligible: true }
  | {
      readonly eligible: false
      readonly disabledReason: string
      readonly refusal: WindowReplyRefusal['reason']
    }

export function evaluateChatTargetEligibility(
  display: NoteOwnerDisplay,
  tab: Tab,
  runtimeTarget: RuntimeClientTarget,
  entry: AgentStatusEntry | undefined,
  workspaceDisabledReason: string | null
): ChatEligibility {
  if (workspaceDisabledReason) {
    return { eligible: false, disabledReason: workspaceDisabledReason, refusal: 'forbidden' }
  }
  if (runtimeTarget.kind === 'environment') {
    if (guardedSendPairingId(runtimeTarget) === null) {
      return { eligible: false, disabledReason: 'Agent is not available', refusal: 'unsupported' }
    }
    const hostEntry = readAppRuntimeStatuses().get(runtimeTarget.environmentId)
    if (hostEntry) {
      const outageKind = nativeChatHostOutageKind(runtimeHostConnectionStateForEntry(hostEntry))
      if (outageKind === 'offline') {
        return {
          eligible: false,
          disabledReason: 'Host is offline',
          refusal: 'window_unavailable'
        }
      }
      const isBot =
        readBotsEnabled() &&
        findBotByWorkspace(readBots(), display.workspaceKey, display.hostId) !== null
      if (isBot && outageKind !== null) {
        return {
          eligible: false,
          disabledReason: 'Host is offline',
          refusal: 'window_unavailable'
        }
      }
    }
  }
  const lifecycle = getStructuredAgentSessionLaunchLifecycle(display.workspaceKey, tab.entityId)
  if (lifecycle === 'pending') {
    return { eligible: false, disabledReason: 'Agent is still starting', refusal: 'busy' }
  }
  if (lifecycle === 'failed') {
    return {
      eligible: false,
      disabledReason: 'Agent failed to start',
      refusal: 'window_unavailable'
    }
  }
  if (lifecycle === 'cancelled') {
    return { eligible: false, disabledReason: 'Chat is no longer open', refusal: 'missing_tab' }
  }
  if (
    lifecycle === 'visibility-unknown' &&
    !structuredAgentSessionLaunchHasRetainedInput(display.workspaceKey, tab.entityId)
  ) {
    return { eligible: false, disabledReason: 'Agent is still starting', refusal: 'busy' }
  }
  if (structuredAgentSessionSendsHeld(tab.entityId)) {
    return { eligible: false, disabledReason: 'Agent is busy', refusal: 'busy' }
  }
  if (entry?.state === 'blocked' || entry?.state === 'waiting') {
    return { eligible: false, disabledReason: 'Agent needs permission', refusal: 'forbidden' }
  }
  const readOwner = findStructuredAgentSessionReadOwner(tab.entityId, runtimeTarget)
  if (readOwner) {
    const readState = readOwner.getSnapshot().state
    if (readState.status === 'error' && isFinalAgentSessionReadRefusal(readState.readRefusal)) {
      return {
        eligible: false,
        disabledReason: 'Chat is no longer open',
        refusal: 'window_unavailable'
      }
    }
    const prompts = pendingStructuredSessionPrompts({
      journalItems: readState.items,
      currentRequests: readState.currentRequests,
      actionablePromptIds: readState.actionablePromptIds
    })
    if (prompts.length > 0 && !pendingPromptsAllUnanswerableHere(prompts)) {
      return { eligible: false, disabledReason: 'Agent needs permission', refusal: 'forbidden' }
    }
  }
  return { eligible: true }
}

function resolveSafeChatCandidateName(
  tab: Tab,
  runtimeTarget: RuntimeClientTarget,
  agentType: NotesSendAgentTarget['agentType']
): string {
  const note = getStructuredAgentSessionStatusFeed(runtimeTarget)
    .getNamingSnapshot()
    .get(tab.entityId)
  const userConversationName =
    note?.conversationNameSource === 'user' && isAgentSessionConversationName(note.conversationName)
      ? sanitizeSafeDisplayLabel(note.conversationName)
      : null
  return (
    userConversationName ??
    sanitizeSafeDisplayLabel(tab.customLabel) ??
    formatAgentTypeLabel(agentType ?? tab.agentSessionAgent)
  )
}

export function buildChatNoteCandidates(
  state: AppState,
  display: NoteOwnerDisplay,
  ownedTabs: OwnedWindowTabsSnapshot,
  derivedTargets: readonly NotesSendAgentTarget[]
): NoteCandidate[] {
  if (ownedTabs.hasAmbiguousGroups) {
    return []
  }
  const tabsBySessionId = new Map<string, Tab[]>()
  for (const tab of ownedTabs.ownedUnifiedTabs) {
    if (!isStructuredTab(tab)) {
      continue
    }
    const list = tabsBySessionId.get(tab.entityId)
    if (list) {
      list.push(tab)
    } else {
      tabsBySessionId.set(tab.entityId, [tab])
    }
  }
  const workspaceDisabledReason = resolveWorkspaceWriteDisabledReason(state, display)
  const candidates: NoteCandidate[] = []
  const now = Date.now()
  for (const derived of derivedTargets) {
    if (derived.messageTarget.kind !== 'structured-session') {
      continue
    }
    const { sessionId } = derived.messageTarget
    const matches = tabsBySessionId.get(sessionId)
    if (!matches || matches.length !== 1) {
      continue
    }
    const tab = matches[0]
    if (tab.id !== derived.tabId) {
      continue
    }
    const runtimeTarget = structuredAgentSessionTargetForTab(state, tab)
    if (!runtimeTarget || executionHostIdForStructuredTarget(runtimeTarget) !== display.hostId) {
      continue
    }
    const entry = state.agentStatusByPaneKey.get(chatPaneKey(sessionId))
    const eligibility = evaluateChatTargetEligibility(
      display,
      tab,
      runtimeTarget,
      entry,
      workspaceDisabledReason
    )
    const disabledReason = eligibility.eligible
      ? derived.disabledReason
      : eligibility.disabledReason
    const name = resolveSafeChatCandidateName(tab, runtimeTarget, derived.agentType)
    const dotState = deriveCandidateDotState(entry, false, now)
    const lastActivityAt = entry?.updatedAt ?? entry?.stateStartedAt ?? tab.lastFocusedAt
    candidates.push({
      tabId: tab.id,
      target: { kind: 'agent-session', entityId: sessionId },
      name,
      ...(disabledReason ? { disabledReason } : {}),
      ...(derived.agentType ? { agentType: derived.agentType } : {}),
      ...(dotState ? { state: dotState } : {}),
      ...(lastActivityAt !== undefined ? { lastActivityAt } : {})
    })
  }
  return candidates
}
