import type {
  DeliverReviewNotesRequest,
  DeliverReviewNotesResponse,
  LaunchReviewNotesAgentRequest,
  LaunchReviewNotesAgentResponse
} from '@/components/editor/review-note-delivery/cross-window-review-notes-client'
import { resolveLaunchableWorkspaceTarget } from '@/components/editor/agent-selection/editor-selection-agent-delivery'
import * as chatQuote from '@/components/native-chat/selection-quotes/native-chat-workspace-selection'
import { focusTerminalTabSurface } from '@/components/terminal-pane/input/focus/focus-terminal-tab-surface'
import { launchAgentInNewTabWithOutcome } from '@/lib/agent-session/launch/new-tab/launch-agent-in-new-tab'
import { newAgentPromptOutcome } from '@/lib/agent-session/launch/prompt/new-agent-prompt-outcome'
import { sendMessageToAgent } from '@/lib/agent-session/messaging/agent-message-send'
import { useAppStore } from '@/store/index'
import { createNonSecureContextUuid } from '../../../shared/identifiers/non-secure-context-uuid'
import {
  REVIEW_NOTES_DELIVER_METHOD,
  REVIEW_NOTES_LAUNCH_METHOD
} from '../../../shared/multi-window/window-bus-protocol'
import {
  evaluateAgentSelectionDeliveryTarget,
  resolveLiveDeliveryInputs
} from './deliver-cross-window-agent-selection'
import { revealWorktreeForAgentSelectionQuote } from './launch-cross-window-agent-with-selection'
import {
  mapAdmissionRefusalToNotesSendResult,
  parseDeliverReviewNotesRequest,
  parseLaunchReviewNotesAgentRequest
} from './review-notes-rpc-parsers'
import {
  failedPrimaryDelegationActionMessage,
  invalidDelegationPayloadMessage,
  unavailablePrimaryWorkspaceMessage
} from './right-sidebar-delegation-payload-parsers'
import type { WindowBusRpcHandlerMap } from './window-bus-client'

export {
  mapAdmissionRefusalToNotesSendResult,
  parseDeliverReviewNotesRequest,
  parseLaunchReviewNotesAgentRequest
}

export async function deliverCrossWindowReviewNotes(
  request: DeliverReviewNotesRequest
): Promise<DeliverReviewNotesResponse> {
  if (!request.prompt.trim()) {
    return { status: 'empty', code: 'empty' }
  }
  const { snapshot, paneRefusal } = resolveLiveDeliveryInputs(
    useAppStore.getState(),
    request.targetKey
  )
  const structured = snapshot?.kind === 'structured-chat'
  const decision = evaluateAgentSelectionDeliveryTarget(snapshot, paneRefusal, request.mode)
  if (!decision.ok) {
    return mapAdmissionRefusalToNotesSendResult(decision.code, decision.reason, structured)
  }

  if (decision.mode === 'add-to-chat') {
    if (
      !revealWorktreeForAgentSelectionQuote(decision.worktreeId, snapshot?.executionHostId ?? null)
    ) {
      return { status: 'not-writable', code: 'session-send-refused', structured }
    }
    const result = await chatQuote.addQuoteToAgent(
      decision.worktreeId,
      decision.messageTarget,
      request.prompt
    )
    return { ...result, structured }
  }

  const result = await sendMessageToAgent({
    worktreeId: decision.worktreeId,
    target: decision.messageTarget,
    prompt: request.prompt,
    submit: true
  })
  return { ...result, structured }
}

export async function launchCrossWindowReviewNotesAgent(
  request: LaunchReviewNotesAgentRequest
): Promise<LaunchReviewNotesAgentResponse> {
  const state = useAppStore.getState()
  const resolvedTarget = resolveLaunchableWorkspaceTarget(
    state,
    request.worktreeId,
    request.selectedExecutionHostId
  )
  if (!resolvedTarget) {
    return {
      ok: false,
      refused: true,
      message: unavailablePrimaryWorkspaceMessage(),
      failure: { status: 'no-active-terminal', code: 'no_active_terminal' }
    }
  }

  const isDraft = request.promptDelivery === 'draft'
  const isDifferentWorkspace = state.activeWorktreeId !== request.worktreeId
  const shouldReveal = isDraft || !isDifferentWorkspace
  if (shouldReveal) {
    if (state.activeView !== 'terminal') {
      state.setActiveView('terminal')
    }
    if (
      isDifferentWorkspace &&
      !revealWorktreeForAgentSelectionQuote(request.worktreeId, resolvedTarget.executionHostId, {
        providesInitialSurface: true
      })
    ) {
      return {
        ok: false,
        refused: true,
        message: unavailablePrimaryWorkspaceMessage(),
        failure: { status: 'not-writable', code: 'session-send-refused' }
      }
    }
  }

  const latestState = useAppStore.getState()
  const groupId =
    latestState.activeGroupIdByWorktree[request.worktreeId] ??
    latestState.groupsByWorktree[request.worktreeId]?.[0]?.id
  const activate = isDraft ? true : !isDifferentWorkspace
  let deliveredSync = false
  const outcome = launchAgentInNewTabWithOutcome(
    {
      requestId: createNonSecureContextUuid(),
      agent: request.agent,
      worktreeId: request.worktreeId,
      ...(resolvedTarget.executionHostId
        ? { workspaceExecutionHostId: resolvedTarget.executionHostId }
        : {}),
      ...(request.requestedSurface ? { requestedSurface: request.requestedSurface } : {}),
      ...(request.selectedExecutionHostId
        ? { selectedExecutionHostId: request.selectedExecutionHostId }
        : {}),
      ...(groupId ? { groupId } : {}),
      ...(request.prompt !== undefined ? { prompt: request.prompt } : {}),
      ...(request.promptDelivery !== undefined ? { promptDelivery: request.promptDelivery } : {}),
      ...(request.launchSource !== undefined ? { launchSource: request.launchSource } : {}),
      ...(request.promptKeptByCaller ? { promptKeptByCaller: true as const } : {}),
      ...(request.agentArgs !== undefined ? { agentArgs: request.agentArgs } : {}),
      ...(request.sessionOptions !== undefined ? { sessionOptions: request.sessionOptions } : {}),
      ...(request.chatSessionOptions !== undefined
        ? { chatSessionOptions: request.chatSessionOptions }
        : {}),
      activate,
      onPromptDelivered: () => {
        deliveredSync = true
      }
    },
    false
  )

  if (!outcome || 'refused' in outcome) {
    return {
      ok: false,
      refused: true,
      message: failedPrimaryDelegationActionMessage(),
      failure: { status: 'not-writable', code: 'session-send-refused' }
    }
  }

  if (activate && outcome.surface.kind === 'local-terminal') {
    focusTerminalTabSurface(outcome.surface.tabId)
  }

  if (outcome.promptDeliveryResult) {
    const promptOutcome = await newAgentPromptOutcome({ delivery: outcome.promptDeliveryResult })
    return {
      ok: true,
      delivered: promptOutcome.delivered,
      ...(promptOutcome.failure ? { failure: promptOutcome.failure } : {})
    }
  }

  return {
    ok: true,
    delivered: request.prompt?.trim() ? deliveredSync : true
  }
}

export const REVIEW_NOTES_PRIMARY_HANDLERS: WindowBusRpcHandlerMap = {
  [REVIEW_NOTES_DELIVER_METHOD]: async (raw: unknown): Promise<DeliverReviewNotesResponse> => {
    const request = parseDeliverReviewNotesRequest(raw)
    if (!request) {
      return { status: 'not-writable', code: 'session-send-refused' }
    }
    return deliverCrossWindowReviewNotes(request)
  },
  [REVIEW_NOTES_LAUNCH_METHOD]: async (raw: unknown): Promise<LaunchReviewNotesAgentResponse> => {
    const request = parseLaunchReviewNotesAgentRequest(raw)
    if (!request) {
      return {
        ok: false,
        refused: true,
        message: invalidDelegationPayloadMessage(),
        failure: { status: 'not-writable', code: 'session-send-refused' }
      }
    }
    return launchCrossWindowReviewNotesAgent(request)
  }
}
