import { toast } from 'sonner'
import type { AiVaultSession } from '../../../shared/ai-vault/contracts/ai-vault-types'
import type { WindowBusTarget } from '../../../shared/multi-window/window-bus-protocol'
import { translate } from '@/i18n/i18n'
import {
  RIGHT_SIDEBAR_DELEGATION_NAMESPACE,
  type ActivateWorkspaceInPrimaryRequest,
  type LaunchAgentPromptInPrimaryRequest,
  type LaunchAgentSessionContinuationInPrimaryRequest,
  type LaunchAgentStartedResult,
  type LaunchSourceControlAgentInPrimaryRequest,
  type LaunchSourceControlAgentInPrimaryResult,
  type OpenAddProjectFromFolderInPrimaryRequest,
  type OpenBotAutomationInPrimaryRequest,
  type OpenFileInPrimaryBrowserRequest,
  type OpenFileInPrimaryBrowserResult,
  type OpenTerminalAtPathInPrimaryRequest,
  type OpenWorkspacePortInPrimaryBrowserRequest,
  type OpenWorkspacePortInPrimaryBrowserResult,
  type OpenWorkspaceUrlInPrimaryBrowserRequest,
  type OpenWorkspaceUrlInPrimaryBrowserResult,
  type PrimaryDelegationActionResult,
  type RevealBotChatInPrimaryRequest,
  type RevealBotChatInPrimaryResult,
  type RevealOrchestrationWorkerInPrimaryRequest,
  type StartFixChecksAgentInPrimaryRequest,
  type VaultJumpToOriginalPaneResult,
  type VaultResumeSessionInPrimaryRequest
} from './right-sidebar-delegation-types'
import { callWindowRpc, isWindowBusError, type WindowBusClient } from './window-bus-client'
import { useWindowTopologyStore } from './window-topology-store'
import { isRecord } from './window-bus-wire'

export * from './right-sidebar-delegation-types'

export const REMOTE_HOST_ACTION_RPC_TIMEOUT_MS = 30_000
export const REMOTE_SESSION_PREP_RPC_TIMEOUT_MS = 60_000

export function resolvePrimaryWindowBusTarget(): WindowBusTarget {
  const topology = useWindowTopologyStore.getState()
  const primaryEntry = Object.values(topology.windowsById).find(
    (entry) => entry?.role === 'primary'
  )
  return {
    kind: 'unicast',
    windowId: primaryEntry?.windowId ?? 'win_primary'
  }
}

export function localizePrimaryDelegationError(error: unknown): string {
  if (isWindowBusError(error)) {
    if (error.code === 'RPC_TIMEOUT') {
      return translate(
        'multiWindow.delegation.primaryTimedOut',
        'The main Orca window took too long to respond. Please try again.'
      )
    }
    if (error.code === 'TARGET_WINDOW_CLOSED' || error.code === 'TARGET_FRAME_ROTATED') {
      return translate(
        'multiWindow.delegation.primaryUnavailable',
        'Could not reach the main Orca window.'
      )
    }
  }
  return translate(
    'multiWindow.delegation.actionFailed',
    'Could not complete this action in the main Orca window.'
  )
}

function maybeNotifyFailureResponse(response: unknown): void {
  if (!isRecord(response) || response.ok !== false || response.alreadyNotified === true) {
    return
  }
  if (response.missingPane === true || response.failureNotified === true) {
    return
  }
  const message =
    typeof response.message === 'string' && response.message.trim()
      ? response.message
      : translate(
          'multiWindow.delegation.actionFailed',
          'Could not complete this action in the main Orca window.'
        )
  toast.error(message)
}

async function invokePrimarySafe<TResponse>(options: {
  method: string
  payload: unknown
  onError: (message: string) => TResponse
  notifyToastOnError?: boolean
  notifyToastOnFailureResponse?: boolean
  timeoutMs?: number
  client?: WindowBusClient
}): Promise<TResponse> {
  const target = resolvePrimaryWindowBusTarget()
  const rpcOptions = { timeoutMs: options.timeoutMs ?? REMOTE_HOST_ACTION_RPC_TIMEOUT_MS }
  try {
    const response = options.client
      ? await options.client.callWindowRpc<TResponse>(
          target,
          RIGHT_SIDEBAR_DELEGATION_NAMESPACE,
          options.method,
          [options.payload],
          rpcOptions
        )
      : await callWindowRpc<TResponse>(
          target,
          RIGHT_SIDEBAR_DELEGATION_NAMESPACE,
          options.method,
          [options.payload],
          rpcOptions
        )
    if (options.notifyToastOnFailureResponse) {
      maybeNotifyFailureResponse(response)
    }
    return response
  } catch (error) {
    const message = localizePrimaryDelegationError(error)
    if (options.notifyToastOnError) {
      toast.error(message)
    }
    return options.onError(message)
  }
}

const invokePrimaryAction = (
  method: string,
  payload: unknown,
  client?: WindowBusClient,
  timeoutMs = REMOTE_HOST_ACTION_RPC_TIMEOUT_MS
): Promise<PrimaryDelegationActionResult> =>
  invokePrimarySafe({
    method,
    payload,
    onError: (message) => ({ ok: false, message }),
    notifyToastOnError: true,
    notifyToastOnFailureResponse: true,
    timeoutMs,
    client
  })

export const delegateOpenFileInPrimaryBrowser = (
  request: OpenFileInPrimaryBrowserRequest,
  client?: WindowBusClient
): Promise<OpenFileInPrimaryBrowserResult> =>
  invokePrimarySafe({
    method: 'openFileInBrowser',
    payload: request,
    onError: (message) => ({ ok: false, message }),
    client
  })

export const delegateOpenWorkspaceUrlInPrimaryBrowser = (
  request: OpenWorkspaceUrlInPrimaryBrowserRequest,
  client?: WindowBusClient
): Promise<OpenWorkspaceUrlInPrimaryBrowserResult> =>
  invokePrimarySafe({
    method: 'openWorkspaceUrlInBrowser',
    payload: request,
    onError: (message) => ({ ok: false, message }),
    client
  })

export const delegateOpenWorkspacePortInPrimaryBrowser = (
  request: OpenWorkspacePortInPrimaryBrowserRequest,
  client?: WindowBusClient
): Promise<OpenWorkspacePortInPrimaryBrowserResult> =>
  invokePrimarySafe({
    method: 'openWorkspacePortInBrowser',
    payload: request,
    onError: (reason) => ({ ok: false, reason }),
    client
  })

export const delegateOpenTerminalAtPathInPrimary = (
  request: OpenTerminalAtPathInPrimaryRequest,
  client?: WindowBusClient
): Promise<PrimaryDelegationActionResult> =>
  invokePrimaryAction('openTerminalAtPath', request, client)

export const delegateOpenAddProjectFromFolderInPrimary = (
  request: OpenAddProjectFromFolderInPrimaryRequest,
  client?: WindowBusClient
): Promise<PrimaryDelegationActionResult> =>
  invokePrimaryAction('openAddProjectFromFolderModal', request, client)

export const delegateActivateWorkspaceInPrimary = (
  request: ActivateWorkspaceInPrimaryRequest,
  client?: WindowBusClient
): Promise<PrimaryDelegationActionResult> =>
  invokePrimaryAction('activateWorkspace', request, client)

export const delegateVaultJumpToOriginalPane = (
  session: AiVaultSession,
  client?: WindowBusClient
): Promise<VaultJumpToOriginalPaneResult> =>
  invokePrimarySafe({
    method: 'vaultJumpToOriginalPane',
    payload: session,
    onError: (message) => ({ ok: false, opened: false, message }),
    notifyToastOnError: true,
    notifyToastOnFailureResponse: true,
    client
  })

export const delegateVaultResumeSessionInPrimary = (
  request: VaultResumeSessionInPrimaryRequest,
  client?: WindowBusClient
): Promise<PrimaryDelegationActionResult> =>
  invokePrimaryAction('vaultResumeSession', request, client, REMOTE_SESSION_PREP_RPC_TIMEOUT_MS)

export const delegateLaunchAgentPromptInPrimary = (
  request: LaunchAgentPromptInPrimaryRequest,
  client?: WindowBusClient
): Promise<PrimaryDelegationActionResult> =>
  invokePrimaryAction('launchAgentPrompt', request, client)

export const delegateLaunchAgentSessionContinuationInPrimary = (
  request: LaunchAgentSessionContinuationInPrimaryRequest,
  client?: WindowBusClient
): Promise<LaunchAgentStartedResult> =>
  invokePrimarySafe({
    method: 'launchAgentSessionContinuation',
    payload: request,
    onError: (message) => ({ ok: false, started: false, message }),
    notifyToastOnError: true,
    notifyToastOnFailureResponse: true,
    client
  })

export const delegateStartFixChecksAgentInPrimary = (
  request: StartFixChecksAgentInPrimaryRequest,
  client?: WindowBusClient
): Promise<LaunchAgentStartedResult> =>
  invokePrimarySafe({
    method: 'startFixChecksAgent',
    payload: request,
    onError: (message) => ({ ok: false, started: false, message }),
    notifyToastOnError: true,
    notifyToastOnFailureResponse: true,
    client
  })

export const delegateLaunchSourceControlAgentInPrimary = (
  request: LaunchSourceControlAgentInPrimaryRequest,
  client?: WindowBusClient
): Promise<LaunchSourceControlAgentInPrimaryResult> =>
  invokePrimarySafe({
    method: 'launchSourceControlAgent',
    payload: request,
    onError: (message) => ({
      ok: false,
      accepted: false,
      delivered: false,
      failureNotified: true,
      message
    }),
    notifyToastOnError: true,
    timeoutMs: REMOTE_SESSION_PREP_RPC_TIMEOUT_MS,
    client
  })

export const delegateRevealBotChatInPrimary = (
  request: RevealBotChatInPrimaryRequest,
  client?: WindowBusClient
): Promise<RevealBotChatInPrimaryResult> =>
  invokePrimarySafe({
    method: 'revealBotChat',
    payload: request,
    onError: (message) => ({ ok: false, opened: false, message }),
    notifyToastOnError: true,
    notifyToastOnFailureResponse: true,
    client
  })

export const delegateRevealOrchestrationWorkerInPrimary = (
  request: RevealOrchestrationWorkerInPrimaryRequest,
  client?: WindowBusClient
): Promise<PrimaryDelegationActionResult> =>
  invokePrimaryAction('revealOrchestrationWorker', request, client)

export const delegateOpenBotAutomationInPrimary = (
  request: OpenBotAutomationInPrimaryRequest,
  client?: WindowBusClient
): Promise<PrimaryDelegationActionResult> =>
  invokePrimaryAction('openBotAutomation', request, client)
