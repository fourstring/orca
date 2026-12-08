import type { TuiAgent } from '../../../../../../shared/agent-launch/catalog/tui-agent'
import type { ExecutionHostId } from '../../../../../../shared/execution-host/execution-host'
import { createNonSecureContextUuid } from '../../../../../../shared/identifiers/non-secure-context-uuid'
import type { LaunchSource } from '../../../../../../shared/telemetry/schemas/telemetry-property-schemas'
import { focusTerminalTabSurface } from '@/components/terminal-pane/input/focus/focus-terminal-tab-surface'
import { launchAgentInNewTabWithOutcome } from '@/lib/agent-session/launch/new-tab/launch-agent-in-new-tab'
import type { AppState } from '@/store/types'
import { isAuxiliaryWorkbenchWindow } from '@/store/slices/right-sidebar/right-sidebar-dock-mode'
import { delegateLaunchSourceControlAgentInPrimary } from '@/window-bus/right-sidebar-delegation-client'
import { canLaunchSourceControlSectionAgentInPlace } from './section-agent-placement'

export type SourceControlWorktreeLaunchInput = {
  store: AppState
  agent: TuiAgent
  worktreeId: string
  groupId?: string | null
  placementWorkspaceId?: string
  initialCwd?: string
  prompt: string
  agentArgs?: string
  actionAgentArgs?: string
  sessionOptions?: Readonly<Record<string, string>>
  chatSessionOptions?: Readonly<Record<string, string>>
  preferredSurface?: 'chat'
  sessionOptionsYieldToAgentArgs?: true
  requestedSurface?: 'terminal' | 'chat'
  selectedExecutionHostId?: ExecutionHostId
  promptDelivery: 'auto-submit' | 'draft' | 'submit-after-ready'
  launchPlatform?: NodeJS.Platform
  launchSource: LaunchSource
  notifyLaunchAccepted: () => void
}

export type SourceControlWorktreeLaunchOutcome = {
  launched: boolean
  launchFailureNotified: boolean
  backgroundWorkspaceId?: string
}

export async function launchSourceControlWorktreeAgent(
  input: SourceControlWorktreeLaunchInput
): Promise<SourceControlWorktreeLaunchOutcome> {
  if (isAuxiliaryWorkbenchWindow()) {
    input.notifyLaunchAccepted()
    const delegated = await delegateLaunchSourceControlAgentInPrimary({
      agent: input.agent,
      worktreeId: input.worktreeId,
      ...(input.groupId !== undefined ? { groupId: input.groupId } : {}),
      ...(input.placementWorkspaceId ? { placementWorkspaceId: input.placementWorkspaceId } : {}),
      ...(input.initialCwd ? { initialCwd: input.initialCwd } : {}),
      prompt: input.prompt,
      ...(input.agentArgs !== undefined ? { agentArgs: input.agentArgs } : {}),
      ...(input.actionAgentArgs !== undefined ? { actionAgentArgs: input.actionAgentArgs } : {}),
      ...(input.sessionOptions ? { sessionOptions: input.sessionOptions } : {}),
      ...(input.chatSessionOptions ? { chatSessionOptions: input.chatSessionOptions } : {}),
      ...(input.preferredSurface ? { preferredSurface: input.preferredSurface } : {}),
      ...(input.sessionOptionsYieldToAgentArgs ? { sessionOptionsYieldToAgentArgs: true } : {}),
      ...(input.requestedSurface ? { requestedSurface: input.requestedSurface } : {}),
      ...(input.selectedExecutionHostId
        ? { selectedExecutionHostId: input.selectedExecutionHostId }
        : {}),
      promptDelivery: input.promptDelivery,
      ...(input.launchPlatform ? { launchPlatform: input.launchPlatform } : {}),
      launchSource: input.launchSource
    })
    return {
      launched: delegated.accepted && delegated.delivered,
      launchFailureNotified: delegated.failureNotified,
      ...(delegated.backgroundWorkspaceId
        ? { backgroundWorkspaceId: delegated.backgroundWorkspaceId }
        : {})
    }
  }

  const inPlace =
    input.placementWorkspaceId &&
    canLaunchSourceControlSectionAgentInPlace(
      input.store,
      input.worktreeId,
      input.placementWorkspaceId
    )
      ? input.placementWorkspaceId
      : undefined

  const result = launchAgentInNewTabWithOutcome({
    requestId: createNonSecureContextUuid(),
    ...(input.placementWorkspaceId && !inPlace ? { activate: false } : {}),
    agent: input.agent,
    worktreeId: inPlace ?? input.worktreeId,
    ...(inPlace && inPlace !== input.worktreeId ? { trustWorktreeId: input.worktreeId } : {}),
    groupId:
      input.placementWorkspaceId && !inPlace
        ? (input.store.activeGroupIdByWorktree[input.worktreeId] ?? input.worktreeId)
        : ((inPlace ? input.store.activeGroupIdByWorktree[inPlace] : undefined) ??
          input.groupId ??
          input.placementWorkspaceId ??
          input.worktreeId),
    ...((!input.placementWorkspaceId || inPlace) && input.initialCwd
      ? { initialCwd: input.initialCwd }
      : {}),
    prompt: input.prompt,
    agentArgs: input.agentArgs,
    ...(input.sessionOptions ? { sessionOptions: input.sessionOptions } : {}),
    ...(input.chatSessionOptions ? { chatSessionOptions: input.chatSessionOptions } : {}),
    ...(input.preferredSurface ? { preferredSurface: input.preferredSurface } : {}),
    ...(input.sessionOptionsYieldToAgentArgs ? { sessionOptionsYieldToAgentArgs: true } : {}),
    requestedSurface: input.requestedSurface,
    ...(input.actionAgentArgs !== undefined ? { actionAgentArgs: input.actionAgentArgs } : {}),
    selectedExecutionHostId: input.selectedExecutionHostId,
    promptDelivery: input.promptDelivery,
    launchPlatform: input.launchPlatform,
    launchSource: input.launchSource
  })

  if (!result || 'refused' in result) {
    return { launched: false, launchFailureNotified: false }
  }
  if (result.surface.kind === 'local-terminal' && (!input.placementWorkspaceId || inPlace)) {
    focusTerminalTabSurface(result.surface.tabId)
  }
  // Park launch state before slow submit-after-ready completes; host writes still wait for delivery.
  input.notifyLaunchAccepted()

  let launched = true
  let launchFailureNotified = false
  if (result.promptDeliveryResult) {
    try {
      const deliveryResult = await result.promptDeliveryResult
      launched = deliveryResult.delivered
      launchFailureNotified = deliveryResult.failureNotified
    } catch (error) {
      console.error('promptDeliveryResult rejected', error)
      launched = false
    }
  }
  const backgroundWorkspaceId =
    input.placementWorkspaceId && !inPlace ? input.worktreeId : undefined
  return {
    launched,
    launchFailureNotified,
    ...(backgroundWorkspaceId ? { backgroundWorkspaceId } : {})
  }
}
