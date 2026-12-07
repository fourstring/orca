import { toast } from 'sonner'
import { translate } from '@/i18n/i18n'
import { useAppStore } from '@/store/index'
import { getIndexedRepoMap } from '@/store/repos/repository-catalog-index'
import { getAgentCatalog } from '@/lib/agent-catalog/agent-catalog'
import { launchAgentInNewTabWithOutcome } from '@/lib/agent-session/launch/new-tab/launch-agent-in-new-tab'
import { sendMessageToAgent } from '@/lib/agent-session/messaging/agent-message-send'
import type { AgentMessageTarget } from '@/lib/agent-session/messaging/agent-message-target'
import { activeAgentNotesSendFailureMessage } from '@/lib/agent-session/messaging/terminal/active-agent-note-send-result'
import { addQuoteToAgent } from '@/components/native-chat/selection-quotes/native-chat-workspace-selection'
import { callWindowRpc, isWindowBusError } from '@/window-bus/window-bus-client'
import { useWindowTopologyStore } from '@/window-bus/window-topology-store'
import { formatAgentTypeLabel } from '../../../../../shared/agent-status/presentation/agent-type-label'
import type { TuiAgent } from '../../../../../shared/agent-launch/catalog/tui-agent'
import { getRepoExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import { createNonSecureContextUuid } from '../../../../../shared/identifiers/non-secure-context-uuid'
import type {
  AgentSelectionDeliveryErrorCode,
  CrossWindowSelectionDeliveryMode,
  DeliverAgentSelectionRequest,
  DeliverAgentSelectionResult,
  FormattedEditorSelectionPayload,
  GlobalAgentTargetRecord,
  LaunchAgentWithSelectionRequest,
  LaunchAgentWithSelectionResult
} from '../../../../../shared/multi-window/global-agent-directory-types'
import {
  AGENT_SELECTION_DELIVER_METHOD,
  AGENT_SELECTION_LAUNCH_METHOD,
  AGENT_SELECTION_RPC_NAMESPACE
} from '../../../../../shared/multi-window/window-bus-protocol'
import type { OrcaWindowId } from '../../../../../shared/multi-window/window-descriptor-types'
import { formatNativeChatQuote } from '../../../../../shared/native-chat/input/quotes/native-chat-quote-selection'

export {
  AGENT_SELECTION_DELIVER_METHOD,
  AGENT_SELECTION_LAUNCH_METHOD,
  AGENT_SELECTION_RPC_NAMESPACE
}

export type CrossWindowAgentSelectionDeliverer = {
  deliverToTarget: (request: DeliverAgentSelectionRequest) => Promise<DeliverAgentSelectionResult>
  launchNewAgent: (
    request: LaunchAgentWithSelectionRequest
  ) => Promise<LaunchAgentWithSelectionResult>
}

let customDeliverer: CrossWindowAgentSelectionDeliverer | null = null

export function registerCrossWindowAgentSelectionDeliverer(
  deliverer: CrossWindowAgentSelectionDeliverer | null
): () => void {
  customDeliverer = deliverer
  return () => {
    if (customDeliverer === deliverer) {
      customDeliverer = null
    }
  }
}

export function isAuxiliaryWorkbenchWindow(): boolean {
  return (
    typeof window !== 'undefined' && window.api?.windows?.bootstrap?.role === 'auxiliary-workbench'
  )
}

const currentWindowId = (): OrcaWindowId | undefined =>
  typeof window !== 'undefined' ? window.api?.windows?.bootstrap?.windowId : undefined

const resolvePrimaryWindowId = (): OrcaWindowId =>
  Object.values(useWindowTopologyStore.getState().windowsById).find(
    (entry) => entry?.role === 'primary'
  )?.windowId ?? 'win_primary'

export function isLaunchableWorkspaceId(
  worktreeId: string | null | undefined
): worktreeId is string {
  return Boolean(
    worktreeId &&
    !worktreeId.startsWith('github-pr:') &&
    useAppStore.getState().getKnownWorktreeById(worktreeId) !== null
  )
}

export function resolveSourceExecutionHostId(worktreeId: string | null | undefined): string | null {
  if (!worktreeId || worktreeId.startsWith('github-pr:')) {
    return null
  }
  const state = useAppStore.getState()
  const wt = state.getKnownWorktreeById(worktreeId)
  if (wt && 'hostId' in wt && typeof wt.hostId === 'string' && wt.hostId) {
    return wt.hostId
  }
  const repo = wt ? getIndexedRepoMap(state.repos).get(wt.repoId) : null
  return repo ? getRepoExecutionHostId(repo) : null
}

export function resolveDefaultLaunchAgentId(): TuiAgent {
  const configured = useAppStore.getState().settings?.defaultTuiAgent
  return configured && configured !== 'blank' ? configured : (getAgentCatalog()[0]?.id ?? 'claude')
}

const toAgentSelectionErrorCode = (error: unknown): AgentSelectionDeliveryErrorCode =>
  isWindowBusError(error) &&
  (error.code === 'AGENT_INPUT_BLOCKED' || error.code === 'AGENT_TARGET_NOT_FOUND')
    ? error.code
    : 'HANDLER_ERROR'

function toLocalMessageTarget(target: GlobalAgentTargetRecord): AgentMessageTarget | null {
  if (target.kind === 'structured-chat') {
    return target.sessionId ? { kind: 'structured-session', sessionId: target.sessionId } : null
  }
  return target.paneId ? { kind: 'terminal', tabId: target.tabId, leafId: target.paneId } : null
}

async function deliverLocallyToTarget(
  target: GlobalAgentTargetRecord,
  mode: CrossWindowSelectionDeliveryMode,
  selection: FormattedEditorSelectionPayload
): Promise<DeliverAgentSelectionResult> {
  if (
    target.inputBlockedReason?.trim() ||
    target.activityState === 'blocked' ||
    target.activityState === 'waiting' ||
    target.activityState === 'exited'
  ) {
    return {
      ok: false,
      errorCode: 'AGENT_INPUT_BLOCKED',
      reason: target.inputBlockedReason?.trim() || 'Agent is not accepting input',
      targetKey: target.targetKey
    }
  }
  const messageTarget = toLocalMessageTarget(target)
  if (!messageTarget) {
    return {
      ok: false,
      errorCode: 'AGENT_TARGET_NOT_FOUND',
      reason: 'Agent target is no longer available',
      targetKey: target.targetKey
    }
  }
  const result =
    mode === 'add-to-chat'
      ? await addQuoteToAgent(
          target.worktreeId,
          messageTarget,
          formatNativeChatQuote(selection.formattedPrompt)
        )
      : await sendMessageToAgent({
          worktreeId: target.worktreeId,
          target: messageTarget,
          prompt: selection.formattedPrompt,
          submit: true
        })
  if (result.status === 'sent') {
    return { ok: true, targetKey: target.targetKey, mode }
  }
  return {
    ok: false,
    errorCode: result.status === 'not-writable' ? 'AGENT_INPUT_BLOCKED' : 'HANDLER_ERROR',
    reason: activeAgentNotesSendFailureMessage(result.status, {
      explicitTarget: true,
      code: result.code,
      subject: 'selection'
    }),
    targetKey: target.targetKey
  }
}

function launchLocallyWithSelection(
  request: LaunchAgentWithSelectionRequest
): LaunchAgentWithSelectionResult {
  const state = useAppStore.getState()
  const catalogEntry = getAgentCatalog().find((item) => item.id === request.agentId)
  const agent: TuiAgent = catalogEntry?.id ?? resolveDefaultLaunchAgentId()
  const groupId =
    request.groupId ??
    state.activeGroupIdByWorktree[request.worktreeId] ??
    state.groupsByWorktree[request.worktreeId]?.[0]?.id
  const activate = request.mode === 'add-to-chat' || state.activeWorktreeId === request.worktreeId
  const prompt =
    request.mode === 'add-to-chat'
      ? formatNativeChatQuote(request.selection.formattedPrompt)
      : request.selection.formattedPrompt
  const outcome = launchAgentInNewTabWithOutcome({
    requestId: createNonSecureContextUuid(),
    agent,
    worktreeId: request.worktreeId,
    ...(groupId ? { groupId } : {}),
    prompt,
    promptDelivery: request.mode === 'send' ? 'submit-after-ready' : 'draft',
    promptKeptByCaller: true,
    launchSource: 'native_chat',
    activate
  })
  if (!outcome || 'refused' in outcome) {
    return {
      ok: false,
      errorCode: 'HANDLER_ERROR',
      reason: 'Could not start a new agent for this selection'
    }
  }
  const tabId = 'tabId' in outcome.surface ? outcome.surface.tabId : null
  return {
    ok: true,
    mode: request.mode,
    tabId,
    surfaceKind: outcome.surface.kind
  }
}

function reportDeliveryToast(
  result: { ok: true } | { ok: false; reason: string },
  mode: CrossWindowSelectionDeliveryMode,
  label: string
): void {
  if (!result.ok) {
    toast.error(
      translate('auto.store.slices.ui.53883b7bc3', "Couldn't send to {{value0}}", {
        value0: label
      }),
      { description: result.reason }
    )
  } else if (mode === 'send') {
    toast.success(
      translate('auto.store.slices.ui.66e3bd7ce6', 'Sent to {{value0}}', { value0: label })
    )
  }
}

export async function deliverEditorSelectionToTarget(args: {
  target: GlobalAgentTargetRecord
  mode: CrossWindowSelectionDeliveryMode
  selection: FormattedEditorSelectionPayload
}): Promise<DeliverAgentSelectionResult> {
  const { target, mode, selection } = args
  const sourceWindowId = currentWindowId()
  const request: DeliverAgentSelectionRequest = {
    targetKey: target.targetKey,
    mode,
    selection,
    ...(sourceWindowId ? { sourceWindowId } : {})
  }
  const needsCrossWindow =
    isAuxiliaryWorkbenchWindow() ||
    (sourceWindowId !== undefined && target.hostWindowId !== sourceWindowId)

  let result: DeliverAgentSelectionResult
  try {
    result = customDeliverer
      ? await customDeliverer.deliverToTarget(request)
      : needsCrossWindow
        ? await callWindowRpc<DeliverAgentSelectionResult>(
            { kind: 'unicast', windowId: target.hostWindowId },
            AGENT_SELECTION_RPC_NAMESPACE,
            AGENT_SELECTION_DELIVER_METHOD,
            [request]
          )
        : await deliverLocallyToTarget(target, mode, selection)
  } catch (error) {
    result = {
      ok: false,
      errorCode: toAgentSelectionErrorCode(error),
      reason: error instanceof Error ? error.message : 'Failed to deliver selection',
      targetKey: target.targetKey
    }
  }

  reportDeliveryToast(
    result,
    mode,
    target.displayTitle.trim() || formatAgentTypeLabel(target.agentId)
  )
  return result
}

export async function launchNewAgentWithEditorSelection(args: {
  worktreeId: string
  executionHostId: string | null
  mode: CrossWindowSelectionDeliveryMode
  selection: FormattedEditorSelectionPayload
  agentId?: string
}): Promise<LaunchAgentWithSelectionResult> {
  const sourceWindowId = currentWindowId()
  const agentId = args.agentId ?? resolveDefaultLaunchAgentId()
  const request: LaunchAgentWithSelectionRequest = {
    worktreeId: args.worktreeId,
    executionHostId: args.executionHostId,
    agentId,
    mode: args.mode,
    selection: args.selection,
    ...(sourceWindowId ? { sourceWindowId } : {})
  }

  let result: LaunchAgentWithSelectionResult
  try {
    result = customDeliverer
      ? await customDeliverer.launchNewAgent(request)
      : isAuxiliaryWorkbenchWindow()
        ? await callWindowRpc<LaunchAgentWithSelectionResult>(
            { kind: 'unicast', windowId: resolvePrimaryWindowId() },
            AGENT_SELECTION_RPC_NAMESPACE,
            AGENT_SELECTION_LAUNCH_METHOD,
            [request]
          )
        : launchLocallyWithSelection(request)
  } catch (error) {
    result = {
      ok: false,
      errorCode: toAgentSelectionErrorCode(error),
      reason: error instanceof Error ? error.message : 'Failed to start agent'
    }
  }

  reportDeliveryToast(result, args.mode, formatAgentTypeLabel(agentId))
  return result
}
