import { resolveLaunchableWorkspaceTarget } from '@/components/editor/agent-selection/editor-selection-agent-delivery'
import { getAgentCatalog } from '@/lib/agent-catalog/agent-catalog'
import { launchAgentInNewTabWithOutcome } from '@/lib/agent-session/launch/new-tab/launch-agent-in-new-tab'
import type { LaunchAgentInNewTabArgs } from '@/lib/agent-session/launch/new-tab/launch-agent-in-new-tab-args'
import { activateAndRevealWorkspace } from '@/lib/workspace/activation/worktree-activation'
import { useAppStore } from '@/store/index'
import type { TuiAgent } from '../../../shared/agent-launch/catalog/tui-agent'
import {
  parseExecutionHostId,
  type ExecutionHostId
} from '../../../shared/execution-host/execution-host'
import { createNonSecureContextUuid } from '../../../shared/identifiers/non-secure-context-uuid'
import type {
  CrossWindowSelectionDeliveryMode,
  DeliverAgentSelectionRequest,
  FormattedEditorSelectionPayload,
  LaunchAgentWithSelectionRequest,
  LaunchAgentWithSelectionResult
} from '../../../shared/multi-window/global-agent-directory-types'
import {
  AGENT_SELECTION_LAUNCH_METHOD,
  AGENT_SELECTION_RPC_NAMESPACE
} from '../../../shared/multi-window/window-bus-protocol'
import {
  isOrcaWindowId,
  type OrcaWindowId
} from '../../../shared/multi-window/window-descriptor-types'
import { formatNativeChatQuote } from '../../../shared/native-chat/input/quotes/native-chat-quote-selection'
import {
  getDefaultWindowBusClient,
  type WindowBusClient,
  type WindowBusRpcHandlerMap
} from './window-bus-client'
import { isRecord } from './window-bus-wire'

export type CrossWindowAgentLaunchStateSnapshot = {
  readonly activeWorktreeId: string | null
  readonly activeGroupIdByWorktree: Readonly<Record<string, string | undefined>>
  readonly groupsByWorktree: Readonly<
    Record<string, readonly { readonly id: string }[] | undefined>
  >
}

export type CrossWindowAgentLaunchPlan = {
  readonly launchArgs: LaunchAgentInNewTabArgs
  readonly shouldRevealWorkspace: boolean
  readonly executionHostId: ExecutionHostId | null
}

export function isFormattedSelectionPayload(
  value: unknown
): value is FormattedEditorSelectionPayload {
  if (!isRecord(value)) {
    return false
  }
  return (
    typeof value.formattedPrompt === 'string' &&
    typeof value.relativeFilePath === 'string' &&
    typeof value.startLine === 'number' &&
    typeof value.endLine === 'number' &&
    (value.side === undefined || value.side === 'original' || value.side === 'modified') &&
    (value.sourceWorktreeId === null || typeof value.sourceWorktreeId === 'string') &&
    (value.executionHostId === null || typeof value.executionHostId === 'string') &&
    typeof value.truncated === 'boolean' &&
    typeof value.byteLength === 'number'
  )
}

function isDeliveryMode(value: unknown): value is CrossWindowSelectionDeliveryMode {
  return value === 'add-to-chat' || value === 'send'
}

export function splitAgentTargetKey(
  targetKey: string
): { readonly hostWindowId: OrcaWindowId; readonly paneKey: string } | null {
  const sep = targetKey.indexOf(':')
  const host = sep > 0 && sep < targetKey.length - 1 ? targetKey.slice(0, sep) : ''
  return isOrcaWindowId(host) ? { hostWindowId: host, paneKey: targetKey.slice(sep + 1) } : null
}

export function parseDeliverAgentSelectionRequest(
  value: unknown
): DeliverAgentSelectionRequest | null {
  if (
    !isRecord(value) ||
    typeof value.targetKey !== 'string' ||
    !value.targetKey ||
    !isDeliveryMode(value.mode) ||
    !isFormattedSelectionPayload(value.selection) ||
    (value.sourceWindowId !== undefined && !isOrcaWindowId(value.sourceWindowId))
  ) {
    return null
  }
  return {
    targetKey: value.targetKey,
    mode: value.mode,
    selection: value.selection,
    ...(value.sourceWindowId !== undefined ? { sourceWindowId: value.sourceWindowId } : {})
  }
}

export function parseLaunchAgentWithSelectionRequest(
  value: unknown
): LaunchAgentWithSelectionRequest | null {
  if (!isRecord(value)) {
    return null
  }
  if (
    typeof value.worktreeId !== 'string' ||
    value.worktreeId.length === 0 ||
    (value.executionHostId !== null && typeof value.executionHostId !== 'string') ||
    typeof value.agentId !== 'string' ||
    !isDeliveryMode(value.mode) ||
    !isFormattedSelectionPayload(value.selection)
  ) {
    return null
  }
  if (value.groupId !== undefined && typeof value.groupId !== 'string') {
    return null
  }
  if (value.sourceWindowId !== undefined && !isOrcaWindowId(value.sourceWindowId)) {
    return null
  }
  return {
    worktreeId: value.worktreeId,
    executionHostId: value.executionHostId,
    agentId: value.agentId,
    mode: value.mode,
    selection: value.selection,
    ...(value.groupId !== undefined ? { groupId: value.groupId } : {}),
    ...(value.sourceWindowId !== undefined ? { sourceWindowId: value.sourceWindowId } : {})
  }
}

function resolveRequestedAgent(agentId: string): TuiAgent {
  const catalog = getAgentCatalog()
  const matched = catalog.find((entry) => entry.id === agentId)
  if (matched) {
    return matched.id
  }
  const configured = useAppStore.getState().settings?.defaultTuiAgent
  if (configured && configured !== 'blank') {
    return configured
  }
  return catalog[0]?.id ?? 'claude'
}

/** Pure launch planner: omits `groupId` for unopened workspaces and keeps cross-workspace sends silent in the background. */
export function planCrossWindowAgentLaunchArgs(args: {
  readonly request: LaunchAgentWithSelectionRequest
  readonly primaryState: CrossWindowAgentLaunchStateSnapshot
  readonly resolvedAgent: TuiAgent
  readonly requestId: string
  readonly resolvedExecutionHostId?: ExecutionHostId | null
}): CrossWindowAgentLaunchPlan {
  const { request, primaryState, resolvedAgent, requestId } = args
  const explicitGroupId = request.groupId?.trim() || undefined
  const groupId =
    explicitGroupId ??
    primaryState.activeGroupIdByWorktree[request.worktreeId] ??
    primaryState.groupsByWorktree[request.worktreeId]?.[0]?.id
  const executionHostId =
    args.resolvedExecutionHostId !== undefined
      ? args.resolvedExecutionHostId
      : request.executionHostId
        ? (parseExecutionHostId(request.executionHostId)?.id ?? null)
        : null
  const isDifferentWorkspace = primaryState.activeWorktreeId !== request.worktreeId
  const isSend = request.mode === 'send'
  const activate = isSend ? !isDifferentWorkspace : true
  const prompt = isSend
    ? request.selection.formattedPrompt
    : formatNativeChatQuote(request.selection.formattedPrompt)

  const launchArgs: LaunchAgentInNewTabArgs = {
    requestId,
    agent: resolvedAgent,
    worktreeId: request.worktreeId,
    ...(executionHostId ? { workspaceExecutionHostId: executionHostId } : {}),
    ...(groupId ? { groupId } : {}),
    prompt,
    promptDelivery: isSend ? 'submit-after-ready' : 'draft',
    ...(isSend ? { promptKeptByCaller: true as const } : {}),
    launchSource: 'native_chat',
    activate
  }

  return {
    launchArgs,
    shouldRevealWorkspace: !isSend,
    executionHostId
  }
}

export function revealWorktreeForAgentSelectionQuote(
  worktreeId: string,
  executionHostId: string | null,
  options?: { readonly providesInitialSurface?: boolean }
): boolean {
  const parsedHost = executionHostId ? parseExecutionHostId(executionHostId) : null
  const result = activateAndRevealWorkspace(worktreeId, {
    ...(parsedHost ? { executionHostId: parsedHost.id } : {}),
    ...(options?.providesInitialSurface ? { providesInitialSurface: true } : {})
  })
  return result !== false
}

export function launchCrossWindowAgentWithSelection(
  request: LaunchAgentWithSelectionRequest
): Promise<LaunchAgentWithSelectionResult> {
  if (!request.selection.formattedPrompt.trim()) {
    return Promise.resolve({
      ok: false,
      errorCode: 'HANDLER_ERROR',
      reason: 'No selection content to send'
    })
  }
  const state = useAppStore.getState()
  const resolvedTarget = resolveLaunchableWorkspaceTarget(
    state,
    request.worktreeId,
    request.executionHostId
  )
  if (!resolvedTarget) {
    return Promise.resolve({
      ok: false,
      errorCode: 'AGENT_TARGET_NOT_FOUND',
      reason: 'Target workspace is no longer available'
    })
  }

  const plan = planCrossWindowAgentLaunchArgs({
    request,
    primaryState: {
      activeWorktreeId: state.activeWorktreeId,
      activeGroupIdByWorktree: state.activeGroupIdByWorktree,
      groupsByWorktree: state.groupsByWorktree
    },
    resolvedAgent: resolveRequestedAgent(request.agentId),
    requestId: createNonSecureContextUuid(),
    resolvedExecutionHostId: resolvedTarget.executionHostId
  })

  if (
    plan.shouldRevealWorkspace &&
    !revealWorktreeForAgentSelectionQuote(request.worktreeId, plan.executionHostId, {
      providesInitialSurface: true
    })
  ) {
    return Promise.resolve({
      ok: false,
      errorCode: 'HANDLER_ERROR',
      reason: 'Target workspace is unavailable'
    })
  }

  const outcome = launchAgentInNewTabWithOutcome(plan.launchArgs, false)
  if (!outcome || 'refused' in outcome) {
    return Promise.resolve({
      ok: false,
      errorCode: 'HANDLER_ERROR',
      reason: 'Could not start a new agent for this selection'
    })
  }

  return Promise.resolve({
    ok: true,
    mode: request.mode,
    tabId: 'tabId' in outcome.surface ? outcome.surface.tabId : null,
    surfaceKind: outcome.surface.kind
  })
}

async function handleLaunchAgentWithSelectionRpc(
  rawRequest: unknown
): Promise<LaunchAgentWithSelectionResult> {
  const request = parseLaunchAgentWithSelectionRequest(rawRequest)
  if (!request) {
    return {
      ok: false,
      errorCode: 'HANDLER_ERROR',
      reason: 'Invalid agent launch request'
    }
  }
  return launchCrossWindowAgentWithSelection(request)
}

export function registerCrossWindowAgentSelectionLaunchHandler(
  client?: WindowBusClient
): () => void {
  const handlers: WindowBusRpcHandlerMap = {
    [AGENT_SELECTION_LAUNCH_METHOD]: (rawRequest: unknown) =>
      handleLaunchAgentWithSelectionRpc(rawRequest)
  }
  return (client ?? getDefaultWindowBusClient()).registerWindowRpcHandlers(
    AGENT_SELECTION_RPC_NAMESPACE,
    handlers
  )
}
