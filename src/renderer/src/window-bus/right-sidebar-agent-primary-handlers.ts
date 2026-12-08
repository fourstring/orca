import { createNonSecureContextUuid } from '../../../shared/identifiers/non-secure-context-uuid'
import { canLaunchSourceControlSectionAgentInPlace } from '@/components/right-sidebar/source-control/ai/section-agent-placement'
import { focusTerminalTabSurface } from '@/components/terminal-pane/input/focus/focus-terminal-tab-surface'
import { launchAgentSessionContinuation } from '@/lib/agent-session/launch/continuation/launch-agent-session-continuation'
import { launchAgentInNewTabWithOutcome } from '@/lib/agent-session/launch/new-tab/launch-agent-in-new-tab'
import { startFixChecksAgent } from '@/lib/source-control/checks/fix-checks-agent-launch'
import { activateAndRevealWorkspace } from '@/lib/workspace/activation/worktree-activation'
import { useAppStore } from '@/store/index'
import * as parsers from './right-sidebar-delegation-payload-parsers'
import type {
  ActivateWorkspaceInPrimaryRequest,
  LaunchAgentStartedResult,
  LaunchSourceControlAgentInPrimaryResult,
  PrimaryDelegationActionResult
} from './right-sidebar-delegation-types'

export function ensurePrimaryTerminalViewAndWorkspace(
  workspaceId: string,
  executionHostId?: ActivateWorkspaceInPrimaryRequest['executionHostId']
): void {
  const state = useAppStore.getState()
  if (state.activeView !== 'terminal') {
    state.setActiveView('terminal')
  }
  if (state.activeWorktreeId !== workspaceId) {
    activateAndRevealWorkspace(workspaceId, executionHostId ? { executionHostId } : undefined)
  }
}

export function executePrimaryLaunchAgentPrompt(raw: unknown): PrimaryDelegationActionResult {
  const req = parsers.parseLaunchAgentPromptRequest(raw)
  if (!req) {
    return { ok: false, message: parsers.invalidDelegationPayloadMessage() }
  }
  if (!parsers.isKnownPrimaryWorkspace(useAppStore.getState(), req.worktreeId)) {
    return { ok: false, message: parsers.unavailablePrimaryWorkspaceMessage() }
  }
  ensurePrimaryTerminalViewAndWorkspace(req.worktreeId)
  const state = useAppStore.getState()
  const groupId =
    state.activeGroupIdByWorktree[req.worktreeId] ?? state.groupsByWorktree[req.worktreeId]?.[0]?.id
  const outcome = launchAgentInNewTabWithOutcome({
    requestId: createNonSecureContextUuid(),
    agent: req.agent,
    worktreeId: req.worktreeId,
    ...(groupId ? { groupId } : {}),
    prompt: req.prompt,
    promptDelivery: req.promptDelivery ?? 'submit-after-ready',
    ...(req.initialCwd ? { initialCwd: req.initialCwd } : {}),
    ...(req.launchSource ? { launchSource: req.launchSource } : {}),
    ...(req.sessionOptions ? { sessionOptions: req.sessionOptions } : {}),
    ...(req.chatSessionOptions ? { chatSessionOptions: req.chatSessionOptions } : {}),
    ...(req.agentArgs !== undefined ? { agentArgs: req.agentArgs } : {})
  })
  const ok = Boolean(outcome && !('refused' in outcome))
  return ok ? { ok: true } : { ok: false, message: parsers.failedPrimaryDelegationActionMessage() }
}

export async function executePrimaryLaunchAgentSessionContinuation(
  raw: unknown
): Promise<LaunchAgentStartedResult> {
  const req = parsers.parseLaunchAgentSessionContinuationRequest(raw)
  if (!req) {
    return { ok: false, started: false, message: parsers.invalidDelegationPayloadMessage() }
  }
  if (
    !parsers.isKnownPrimaryWorkspace(
      useAppStore.getState(),
      req.worktreeId,
      req.launchChoice?.executionHostId
    )
  ) {
    return {
      ok: false,
      started: false,
      message: parsers.unavailablePrimaryWorkspaceMessage()
    }
  }
  ensurePrimaryTerminalViewAndWorkspace(req.worktreeId, req.launchChoice?.executionHostId)
  const state = useAppStore.getState()
  const groupId =
    state.activeGroupIdByWorktree[req.worktreeId] ??
    state.groupsByWorktree[req.worktreeId]?.[0]?.id ??
    req.groupId
  const started = await launchAgentSessionContinuation({
    agent: req.agent,
    prompt: req.prompt,
    worktreeId: req.worktreeId,
    ...(groupId ? { groupId } : {}),
    ...(req.initialCwd !== undefined ? { initialCwd: req.initialCwd } : {}),
    ...(req.launchChoice ? { launchChoice: req.launchChoice } : {}),
    launchSource: req.launchSource,
    ...(req.sessionOptions ? { sessionOptions: req.sessionOptions } : {}),
    ...(req.chatSessionOptions ? { chatSessionOptions: req.chatSessionOptions } : {}),
    ...(req.agentArgs !== undefined ? { agentArgs: req.agentArgs } : {})
  })
  return started
    ? { ok: true, started: true }
    : { ok: false, started: false, message: parsers.failedPrimaryDelegationActionMessage() }
}

export async function executePrimaryStartFixChecksAgent(
  raw: unknown
): Promise<LaunchAgentStartedResult> {
  const req = parsers.parseStartFixChecksAgentRequest(raw)
  if (!req) {
    return { ok: false, started: false, message: parsers.invalidDelegationPayloadMessage() }
  }
  const state = useAppStore.getState()
  if (!state.repos.some((repo) => repo.id === req.repoId)) {
    return {
      ok: false,
      started: false,
      message: parsers.unavailablePrimaryWorkspaceMessage()
    }
  }
  if (req.worktreeId && !parsers.isKnownPrimaryWorkspace(state, req.worktreeId)) {
    return {
      ok: false,
      started: false,
      message: parsers.unavailablePrimaryWorkspaceMessage()
    }
  }
  if (state.activeView !== 'terminal') {
    state.setActiveView('terminal')
  }
  const started = await startFixChecksAgent(req)
  return started
    ? { ok: true, started: true }
    : { ok: false, started: false, message: parsers.failedPrimaryDelegationActionMessage() }
}

export async function executePrimaryLaunchSourceControlAgent(
  raw: unknown
): Promise<LaunchSourceControlAgentInPrimaryResult> {
  const req = parsers.parseLaunchSourceControlAgentRequest(raw)
  if (!req) {
    return {
      ok: false,
      accepted: false,
      delivered: false,
      failureNotified: false,
      message: parsers.invalidDelegationPayloadMessage()
    }
  }
  const store = useAppStore.getState()
  if (!parsers.isKnownPrimaryWorkspace(store, req.worktreeId, req.selectedExecutionHostId)) {
    return {
      ok: false,
      accepted: false,
      delivered: false,
      failureNotified: false,
      message: parsers.unavailablePrimaryWorkspaceMessage()
    }
  }
  const inPlace =
    req.placementWorkspaceId &&
    canLaunchSourceControlSectionAgentInPlace(store, req.worktreeId, req.placementWorkspaceId)
      ? req.placementWorkspaceId
      : undefined
  const targetWorkspaceId = inPlace ?? req.worktreeId
  if (!req.placementWorkspaceId || inPlace) {
    ensurePrimaryTerminalViewAndWorkspace(targetWorkspaceId, req.selectedExecutionHostId)
  }
  const latestStore = useAppStore.getState()
  const resolvedGroupId =
    req.placementWorkspaceId && !inPlace
      ? (latestStore.activeGroupIdByWorktree[req.worktreeId] ?? req.worktreeId)
      : ((inPlace ? latestStore.activeGroupIdByWorktree[inPlace] : undefined) ??
        latestStore.activeGroupIdByWorktree[targetWorkspaceId] ??
        req.groupId ??
        req.placementWorkspaceId ??
        req.worktreeId)

  const result = launchAgentInNewTabWithOutcome({
    requestId: createNonSecureContextUuid(),
    ...(req.placementWorkspaceId && !inPlace ? { activate: false } : {}),
    agent: req.agent,
    worktreeId: targetWorkspaceId,
    ...(inPlace && inPlace !== req.worktreeId ? { trustWorktreeId: req.worktreeId } : {}),
    groupId: resolvedGroupId,
    ...((!req.placementWorkspaceId || inPlace) && req.initialCwd
      ? { initialCwd: req.initialCwd }
      : {}),
    prompt: req.prompt,
    ...(req.agentArgs !== undefined ? { agentArgs: req.agentArgs } : {}),
    ...(req.sessionOptions ? { sessionOptions: req.sessionOptions } : {}),
    ...(req.chatSessionOptions ? { chatSessionOptions: req.chatSessionOptions } : {}),
    ...(req.preferredSurface ? { preferredSurface: req.preferredSurface } : {}),
    ...(req.sessionOptionsYieldToAgentArgs ? { sessionOptionsYieldToAgentArgs: true } : {}),
    ...(req.requestedSurface ? { requestedSurface: req.requestedSurface } : {}),
    ...(req.actionAgentArgs !== undefined ? { actionAgentArgs: req.actionAgentArgs } : {}),
    ...(req.selectedExecutionHostId
      ? { selectedExecutionHostId: req.selectedExecutionHostId }
      : {}),
    promptDelivery: req.promptDelivery,
    ...(req.launchPlatform ? { launchPlatform: req.launchPlatform } : {}),
    launchSource: req.launchSource
  })

  if (!result || 'refused' in result) {
    return {
      ok: false,
      accepted: false,
      delivered: false,
      failureNotified: false,
      message: parsers.failedPrimaryDelegationActionMessage()
    }
  }
  if (result.surface.kind === 'local-terminal' && (!req.placementWorkspaceId || inPlace)) {
    focusTerminalTabSurface(result.surface.tabId)
  }
  let delivered = true
  let failureNotified = false
  if (result.promptDeliveryResult) {
    try {
      const deliveryResult = await result.promptDeliveryResult
      delivered = deliveryResult.delivered
      failureNotified = deliveryResult.failureNotified
    } catch {
      delivered = false
    }
  }
  const backgroundWorkspaceId = req.placementWorkspaceId && !inPlace ? req.worktreeId : undefined
  return {
    ok: delivered,
    accepted: true,
    delivered,
    failureNotified,
    ...(backgroundWorkspaceId ? { backgroundWorkspaceId } : {}),
    ...(!delivered ? { message: parsers.failedPrimaryDelegationActionMessage() } : {})
  }
}
