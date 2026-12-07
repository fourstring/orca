import * as activityProj from '@/components/activity/threads/activity-thread-projection'
import { registerCrossWindowAgentSelectionDeliverer } from '@/components/editor/agent-selection/editor-selection-agent-delivery'
import * as chatQuote from '@/components/native-chat/selection-quotes/native-chat-workspace-selection'
import { sendMessageToAgent } from '@/lib/agent-session/messaging/agent-message-send'
import type { AgentMessageTarget } from '@/lib/agent-session/messaging/agent-message-target'
import { terminalPaneSendRefusal } from '@/lib/agent-session/messaging/running-agent-targets'
import * as noteResult from '@/lib/agent-session/messaging/terminal/active-agent-note-send-result'
import { ownWorkspaceKeys } from '@/lib/workspace/ownership/own-workspace-entries'
import { getStructuredChatTabNames } from '@/runtime/native-chat/naming/structured-chat-name-observation'
import { useAppStore } from '@/store/index'
import type { AppState } from '@/store/types'
import { chatPaneKeySessionId } from '../../../shared/agent-session/view/chat-pane-address'
import { isStructuredTab } from '../../../shared/agent-session/view/structured-agent-session-tab'
import type * as dirTypes from '../../../shared/multi-window/global-agent-directory-types'
import * as proto from '../../../shared/multi-window/window-bus-protocol'
import { formatNativeChatQuote } from '../../../shared/native-chat/input/quotes/native-chat-quote-selection'
import { parsePaneKey } from '../../../shared/workspace-layout/stable-pane-id'
import * as dirStore from './global-agent-directory-store'
import * as launchSel from './launch-cross-window-agent-with-selection'
import * as busClient from './window-bus-client'
import { buildWorkspaceAgentTargets } from './workspace-agent-target-projection'

export { parseDeliverAgentSelectionRequest } from './launch-cross-window-agent-with-selection'

export type AgentSelectionDeliveryModeInput = dirTypes.CrossWindowSelectionDeliveryMode | 'add'
export type AgentSelectionDeliveryKind =
  | 'composer-quote'
  | 'pty-quote'
  | 'pty-send'
  | 'structured-send'
export type AgentSelectionTargetSnapshot = Pick<
  dirTypes.GlobalAgentTargetRecord,
  | 'targetKey'
  | 'worktreeId'
  | 'kind'
  | 'tabId'
  | 'paneId'
  | 'sessionId'
  | 'activityState'
  | 'inputBlockedReason'
> & { readonly exists?: boolean; readonly hasComposer?: boolean }

export type AgentSelectionDeliveryDecision =
  | {
      readonly ok: true
      readonly mode: dirTypes.CrossWindowSelectionDeliveryMode
      readonly deliveryKind: AgentSelectionDeliveryKind
      readonly targetKey: string
      readonly worktreeId: string
      readonly messageTarget: AgentMessageTarget
    }
  | {
      readonly ok: false
      readonly code: 'AGENT_TARGET_NOT_FOUND' | 'AGENT_INPUT_BLOCKED'
      readonly reason: string
      readonly targetKey?: string
    }

const BLOCKED_SEND_STATUSES = new Set<noteResult.ActiveAgentNotesSendStatus>([
  'permission',
  'approval-unseen',
  'host-update-required',
  'not-writable',
  'not-ready'
])

const resolveMessageTarget = (t: AgentSelectionTargetSnapshot): AgentMessageTarget | null =>
  t.kind === 'structured-chat'
    ? t.sessionId
      ? { kind: 'structured-session', sessionId: t.sessionId }
      : null
    : t.paneId
      ? { kind: 'terminal', tabId: t.tabId, leafId: t.paneId }
      : null

const fail = (
  errorCode: dirTypes.AgentSelectionDeliveryErrorCode,
  reason: string,
  targetKey?: string
): dirTypes.DeliverAgentSelectionResult => ({
  ok: false,
  errorCode,
  reason,
  ...(targetKey !== undefined ? { targetKey } : {})
})

/** Pure admission decision guarding PTY writes against missing targets, permission prompts, and approval refusals. */
export function evaluateAgentSelectionDeliveryTarget(
  targetSnapshot: AgentSelectionTargetSnapshot | null | undefined,
  paneRefusal: string | null | undefined,
  mode: AgentSelectionDeliveryModeInput
): AgentSelectionDeliveryDecision {
  if (!targetSnapshot) {
    return {
      ok: false,
      code: 'AGENT_TARGET_NOT_FOUND',
      reason: 'Agent target is no longer available'
    }
  }
  const { targetKey, activityState } = targetSnapshot
  const messageTarget =
    targetSnapshot.exists === false || activityState === 'exited'
      ? null
      : resolveMessageTarget(targetSnapshot)
  if (!messageTarget) {
    const reason =
      activityState === 'exited'
        ? targetSnapshot.inputBlockedReason?.trim() || 'Terminal is no longer available'
        : 'Agent target is no longer available'
    return { ok: false, code: 'AGENT_TARGET_NOT_FOUND', reason, targetKey }
  }

  const normalizedMode: dirTypes.CrossWindowSelectionDeliveryMode =
    mode === 'add' ? 'add-to-chat' : mode
  const deliveryKind: AgentSelectionDeliveryKind =
    normalizedMode === 'send'
      ? targetSnapshot.kind === 'structured-chat'
        ? 'structured-send'
        : 'pty-send'
      : targetSnapshot.kind === 'structured-chat' || targetSnapshot.hasComposer === true
        ? 'composer-quote'
        : 'pty-quote'

  if (normalizedMode === 'send' || deliveryKind !== 'composer-quote') {
    const blocked = targetSnapshot.inputBlockedReason?.trim() || null
    const refusal =
      paneRefusal?.trim() ||
      (activityState === 'blocked'
        ? (blocked ?? 'Agent needs permission')
        : activityState === 'waiting'
          ? (blocked ?? 'Agent is waiting for approval')
          : blocked)
    if (refusal) {
      return { ok: false, code: 'AGENT_INPUT_BLOCKED', reason: refusal, targetKey }
    }
  }

  return {
    ok: true,
    mode: normalizedMode,
    deliveryKind,
    targetKey,
    worktreeId: targetSnapshot.worktreeId,
    messageTarget
  }
}

function resolveWorktreeIdForTarget(
  state: AppState,
  targetKey: string,
  paneKey: string
): string | null {
  const known =
    dirStore.selectAgentTargetByKey(dirStore.useGlobalAgentDirectoryStore.getState(), targetKey)
      ?.worktreeId ?? state.agentStatusByPaneKey.get(paneKey)?.worktreeId
  if (known) {
    return known
  }
  const term = parsePaneKey(paneKey)
  if (term) {
    return (
      ownWorkspaceKeys(state.tabsByWorktree).find((id) =>
        state.tabsByWorktree[id]?.some((t) => t.id === term.tabId)
      ) ?? null
    )
  }
  const sid = chatPaneKeySessionId(paneKey)
  return sid
    ? (ownWorkspaceKeys(state.unifiedTabsByWorktree).find((id) =>
        state.unifiedTabsByWorktree[id]?.some((t) => isStructuredTab(t) && t.entityId === sid)
      ) ?? null)
    : null
}

function resolveLiveDeliveryInputs(state: AppState, targetKey: string) {
  const parsed = launchSel.splitAgentTargetKey(targetKey)
  const worktreeId = parsed ? resolveWorktreeIdForTarget(state, targetKey, parsed.paneKey) : null
  if (!parsed || !worktreeId) {
    return { snapshot: null, paneRefusal: null }
  }
  // Refresh activity thread projection synchronously so mid-coalesce permission prompts are never missed.
  activityProj.readActivityThreadSnapshot('all', activityProj.getActivityThreadInputs('all'))
  const live = buildWorkspaceAgentTargets(
    state,
    worktreeId,
    parsed.hostWindowId,
    getStructuredChatTabNames(),
    Date.now()
  ).find((candidate) => candidate.targetKey === targetKey)
  if (!live) {
    return { snapshot: null, paneRefusal: null }
  }

  const isTerm = live.kind === 'tui-terminal'
  const tab = isTerm ? state.tabsByWorktree[worktreeId]?.find((t) => t.id === live.tabId) : null
  const pty =
    isTerm && live.paneId
      ? state.terminalLayoutsByTabId[live.tabId]?.ptyIdsByLeafId?.[live.paneId]
      : null
  const exists = isTerm
    ? Boolean(tab && pty && state.ptyIdsByTabId[live.tabId]?.includes(pty))
    : Boolean(
        live.sessionId &&
        state.unifiedTabsByWorktree[worktreeId]?.some(
          (t) => isStructuredTab(t) && t.entityId === live.sessionId
        )
      )
  const paneRefusal =
    isTerm && live.paneId
      ? (terminalPaneSendRefusal(state, worktreeId, live.tabId, live.paneId) ?? null)
      : null
  const raw = state.agentStatusByPaneKey.get(parsed.paneKey)?.state
  const activityState = raw === 'blocked' || raw === 'waiting' ? raw : live.activityState
  const msgTarget = resolveMessageTarget(live)
  const hasComposer = Boolean(
    msgTarget && chatQuote.workspaceChatTargetFor(state, worktreeId, msgTarget)
  )
  return { snapshot: { ...live, activityState, exists, hasComposer }, paneRefusal }
}

const sendFailure = (
  result: noteResult.ActiveAgentNotesSendResult,
  targetKey: string
): dirTypes.DeliverAgentSelectionResult =>
  fail(
    result.status === 'no-active-terminal'
      ? 'AGENT_TARGET_NOT_FOUND'
      : BLOCKED_SEND_STATUSES.has(result.status)
        ? 'AGENT_INPUT_BLOCKED'
        : 'HANDLER_ERROR',
    noteResult.activeAgentNotesSendFailureMessage(result.status, {
      explicitTarget: true,
      code: result.code,
      subject: 'selection'
    }),
    targetKey
  )

export async function deliverCrossWindowAgentSelection(
  request: dirTypes.DeliverAgentSelectionRequest
): Promise<dirTypes.DeliverAgentSelectionResult> {
  if (!request.selection.formattedPrompt.trim()) {
    return sendFailure({ status: 'empty', code: 'empty' }, request.targetKey)
  }
  const { snapshot, paneRefusal } = resolveLiveDeliveryInputs(
    useAppStore.getState(),
    request.targetKey
  )
  const decision = evaluateAgentSelectionDeliveryTarget(snapshot, paneRefusal, request.mode)
  if (!decision.ok) {
    return fail(decision.code, decision.reason, request.targetKey)
  }

  let result: noteResult.ActiveAgentNotesSendResult
  if (decision.mode === 'add-to-chat') {
    if (
      !launchSel.revealWorktreeForAgentSelectionQuote(
        decision.worktreeId,
        snapshot?.executionHostId ?? null
      )
    ) {
      return fail('HANDLER_ERROR', 'Target workspace is unavailable', request.targetKey)
    }
    result = await chatQuote.addQuoteToAgent(
      decision.worktreeId,
      decision.messageTarget,
      formatNativeChatQuote(request.selection.formattedPrompt)
    )
  } else {
    result = await sendMessageToAgent({
      worktreeId: decision.worktreeId,
      target: decision.messageTarget,
      prompt: request.selection.formattedPrompt,
      submit: true
    })
  }
  return result.status === 'sent'
    ? { ok: true, targetKey: request.targetKey, mode: decision.mode }
    : sendFailure(result, request.targetKey)
}

export function registerCrossWindowAgentSelectionDeliveryHandler(
  client?: busClient.WindowBusClient
): () => void {
  const handlers: busClient.WindowBusRpcHandlerMap = {
    [proto.AGENT_SELECTION_DELIVER_METHOD]: async (rawRequest: unknown) => {
      const req = launchSel.parseDeliverAgentSelectionRequest(rawRequest)
      return req
        ? deliverCrossWindowAgentSelection(req)
        : fail('HANDLER_ERROR', 'Invalid agent selection delivery request')
    }
  }
  const stopRpc = (client ?? busClient.getDefaultWindowBusClient()).registerWindowRpcHandlers(
    proto.AGENT_SELECTION_RPC_NAMESPACE,
    handlers
  )
  const stopLocalBridge = client
    ? null
    : registerCrossWindowAgentSelectionDeliverer({
        deliverToTarget: (request) => {
          const parsed = launchSel.splitAgentTargetKey(request.targetKey)
          return parsed && parsed.hostWindowId !== busClient.getDefaultWindowBusClient().windowId
            ? busClient.callWindowRpc<dirTypes.DeliverAgentSelectionResult>(
                { kind: 'unicast', windowId: parsed.hostWindowId },
                proto.AGENT_SELECTION_RPC_NAMESPACE,
                proto.AGENT_SELECTION_DELIVER_METHOD,
                [request]
              )
            : deliverCrossWindowAgentSelection(request)
        },
        launchNewAgent: launchSel.launchCrossWindowAgentWithSelection
      })
  return () => {
    stopLocalBridge?.()
    stopRpc()
  }
}
