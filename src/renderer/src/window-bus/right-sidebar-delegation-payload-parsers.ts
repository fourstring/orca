import {
  isAiVaultAgent,
  type AiVaultSession
} from '../../../shared/ai-vault/contracts/ai-vault-types'
import {
  parseExecutionHostId,
  type ExecutionHostId
} from '../../../shared/execution-host/execution-host'
import type { RuntimeClientTarget } from '../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { isFloatingWorkspaceId } from '../../../shared/workspace/identity/floating-workspace-worktree'
import { parseWorkspaceKey } from '../../../shared/workspace/identity/workspace-scope'
import { isWorktreeRetiredByRemoval } from '../../../shared/worktree/removal/removal-visibility'
import { translate } from '@/i18n/i18n'
import { getAgentCatalog } from '@/lib/agent-catalog/agent-catalog'
import { findFolderWorkspaceOwner } from '@/lib/workspace/ownership/folder-workspace-runtime-owner'
import type { AppState } from '@/store/types'
import { selectFolderWorkspaces } from '@/store/workspaces/catalog/workspace-record-fields'
import type {
  ActivateWorkspaceInPrimaryRequest,
  LaunchAgentPromptInPrimaryRequest,
  LaunchAgentSessionContinuationInPrimaryRequest,
  LaunchSourceControlAgentInPrimaryRequest,
  OpenAddProjectFromFolderInPrimaryRequest,
  OpenBotAutomationInPrimaryRequest,
  OpenFileInPrimaryBrowserRequest,
  OpenTerminalAtPathInPrimaryRequest,
  OpenWorkspacePortInPrimaryBrowserRequest,
  OpenWorkspaceUrlInPrimaryBrowserRequest,
  RevealBotChatInPrimaryRequest,
  RevealOrchestrationWorkerInPrimaryRequest,
  StartFixChecksAgentInPrimaryRequest,
  VaultResumeSessionInPrimaryRequest
} from './right-sidebar-delegation-types'
import { isRecord } from './window-bus-wire'

const isStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0
const isOptStr = (v: unknown): v is string | undefined => v === undefined || typeof v === 'string'
const isNullableStr = (v: unknown): v is string | null | undefined =>
  v === undefined || v === null || typeof v === 'string'
const isHostId = (v: unknown): v is ExecutionHostId =>
  typeof v === 'string' && parseExecutionHostId(v) !== null
const isOptHostId = (v: unknown): v is ExecutionHostId | undefined => v === undefined || isHostId(v)
const isTuiAgent = (v: unknown): v is LaunchAgentPromptInPrimaryRequest['agent'] =>
  typeof v === 'string' && Object.hasOwn(getAgentCatalog(), v)
const isStringMap = (v: unknown): v is Readonly<Record<string, string>> =>
  isRecord(v) && !Array.isArray(v) && Object.values(v).every((item) => typeof item === 'string')
const isOptStringMap = (v: unknown): v is Readonly<Record<string, string>> | undefined =>
  v === undefined || isStringMap(v)

export function invalidDelegationPayloadMessage(): string {
  return translate(
    'multiWindow.delegation.invalidRequest',
    'Could not complete this cross-window request.'
  )
}

export function unavailablePrimaryWorkspaceMessage(): string {
  return translate(
    'multiWindow.delegation.workspaceUnavailable',
    'Target workspace is no longer available in the main Orca window.'
  )
}

export function failedPrimaryDelegationActionMessage(): string {
  return translate(
    'multiWindow.delegation.actionFailed',
    'Could not complete this action in the main Orca window.'
  )
}

export function isKnownPrimaryWorkspace(
  state: AppState,
  workspaceId: string,
  executionHostId?: ExecutionHostId
): boolean {
  if (!isStr(workspaceId)) {
    return false
  }
  if (isFloatingWorkspaceId(workspaceId)) {
    return true
  }
  const scope = parseWorkspaceKey(workspaceId)
  if (scope?.type === 'folder') {
    if (executionHostId) {
      return findFolderWorkspaceOwner(state, scope.folderWorkspaceId, executionHostId) !== null
    }
    return (
      findFolderWorkspaceOwner(state, scope.folderWorkspaceId) !== null ||
      selectFolderWorkspaces(state).some((entry) => entry.id === scope.folderWorkspaceId)
    )
  }
  const known = state.getKnownWorktreeById(workspaceId, executionHostId)
  if (known != null) {
    return !isWorktreeRetiredByRemoval(known)
  }
  if (executionHostId) {
    return false
  }
  const fallback = state.allWorktrees().find((entry) => entry.id === workspaceId)
  return fallback != null && !isWorktreeRetiredByRemoval(fallback)
}

export function isSafeHttpUrl(value: unknown): value is string {
  if (!isStr(value)) {
    return false
  }
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

const isRuntimeTarget = (v: unknown): v is RuntimeClientTarget =>
  isRecord(v) && (v.kind === 'local' || (v.kind === 'environment' && isStr(v.environmentId)))

const isOpenFileReq = (v: unknown): v is OpenFileInPrimaryBrowserRequest =>
  isRecord(v) &&
  isStr(v.filePath) &&
  isStr(v.worktreeId) &&
  (v.placementWorkspaceId === undefined || isStr(v.placementWorkspaceId)) &&
  isOptHostId(v.fileExecutionHostId)

export const parseOpenFileInBrowserRequest = (v: unknown): OpenFileInPrimaryBrowserRequest | null =>
  isOpenFileReq(v) ? v : null

const isOpenUrlReq = (v: unknown): v is OpenWorkspaceUrlInPrimaryBrowserRequest =>
  isRecord(v) && isStr(v.workspaceId) && isSafeHttpUrl(v.url) && isOptStr(v.title)

export const parseOpenWorkspaceUrlInBrowserRequest = (
  v: unknown
): OpenWorkspaceUrlInPrimaryBrowserRequest | null => (isOpenUrlReq(v) ? v : null)

const isOpenPortReq = (v: unknown): v is OpenWorkspacePortInPrimaryBrowserRequest =>
  isRecord(v) &&
  isRecord(v.port) &&
  typeof v.port.port === 'number' &&
  Number.isInteger(v.port.port) &&
  v.port.port >= 1 &&
  v.port.port <= 65535 &&
  isStr(v.port.connectHost) &&
  isNullableStr(v.activeWorktreeId) &&
  (v.runtimeTarget === null || isRuntimeTarget(v.runtimeTarget))

export const parseOpenWorkspacePortInBrowserRequest = (
  v: unknown
): OpenWorkspacePortInPrimaryBrowserRequest | null => (isOpenPortReq(v) ? v : null)

const isOpenTerminalReq = (v: unknown): v is OpenTerminalAtPathInPrimaryRequest =>
  isRecord(v) && isStr(v.worktreeId) && isStr(v.startupCwd)

export const parseOpenTerminalAtPathRequest = (
  v: unknown
): OpenTerminalAtPathInPrimaryRequest | null => (isOpenTerminalReq(v) ? v : null)

const isAddProjectReq = (v: unknown): v is OpenAddProjectFromFolderInPrimaryRequest =>
  isRecord(v) &&
  isRecord(v.modalData) &&
  !Array.isArray(v.modalData) &&
  isStr(v.modalData.folderPath)

export const parseOpenAddProjectFromFolderRequest = (
  v: unknown
): OpenAddProjectFromFolderInPrimaryRequest | null => (isAddProjectReq(v) ? v : null)

const isActivateWorkspaceReq = (v: unknown): v is ActivateWorkspaceInPrimaryRequest =>
  isRecord(v) &&
  isStr(v.worktreeId) &&
  isOptHostId(v.executionHostId) &&
  (v.revealInSidebar === undefined || typeof v.revealInSidebar === 'boolean')

export const parseActivateWorkspaceRequest = (
  v: unknown
): ActivateWorkspaceInPrimaryRequest | null => (isActivateWorkspaceReq(v) ? v : null)

const isVaultSession = (v: unknown): v is AiVaultSession =>
  isRecord(v) &&
  isAiVaultAgent(v.agent) &&
  isStr(v.sessionId) &&
  typeof v.filePath === 'string' &&
  isOptHostId(v.executionHostId) &&
  (v.structuredSession === undefined ||
    (isRecord(v.structuredSession) &&
      isStr(v.structuredSession.sessionId) &&
      isStr(v.structuredSession.workspaceId)))

export const parseAiVaultSessionPayload = (v: unknown): AiVaultSession | null =>
  isVaultSession(v) ? v : null

const isVaultResumeReq = (v: unknown): v is VaultResumeSessionInPrimaryRequest =>
  isRecord(v) &&
  isVaultSession(v.session) &&
  (v.mode === 'resume' || v.mode === 'new-cli' || v.mode === 'new-chat') &&
  (v.targetWorktreeId === undefined || isStr(v.targetWorktreeId))

export const parseVaultResumeSessionRequest = (
  v: unknown
): VaultResumeSessionInPrimaryRequest | null => (isVaultResumeReq(v) ? v : null)

const isLaunchPromptReq = (v: unknown): v is LaunchAgentPromptInPrimaryRequest =>
  isRecord(v) &&
  isTuiAgent(v.agent) &&
  isStr(v.worktreeId) &&
  isStr(v.prompt) &&
  (v.promptDelivery === undefined ||
    v.promptDelivery === 'draft' ||
    v.promptDelivery === 'submit-after-ready') &&
  isNullableStr(v.initialCwd) &&
  isOptStringMap(v.sessionOptions) &&
  isOptStringMap(v.chatSessionOptions) &&
  isNullableStr(v.agentArgs)

export const parseLaunchAgentPromptRequest = (
  v: unknown
): LaunchAgentPromptInPrimaryRequest | null => (isLaunchPromptReq(v) ? v : null)

const isLaunchChoice = (
  v: unknown
): v is NonNullable<LaunchAgentSessionContinuationInPrimaryRequest['launchChoice']> =>
  isRecord(v) &&
  isTuiAgent(v.agent) &&
  (v.route === 'terminal-tui' || v.route === 'structured-native-chat') &&
  isOptHostId(v.executionHostId) &&
  (v.requestedSurface === undefined ||
    v.requestedSurface === 'terminal' ||
    v.requestedSurface === 'chat')

const isContinuationReq = (v: unknown): v is LaunchAgentSessionContinuationInPrimaryRequest =>
  isRecord(v) &&
  isTuiAgent(v.agent) &&
  isStr(v.worktreeId) &&
  isStr(v.prompt) &&
  isStr(v.launchSource) &&
  isNullableStr(v.groupId) &&
  isNullableStr(v.initialCwd) &&
  (v.launchChoice === undefined || isLaunchChoice(v.launchChoice)) &&
  isOptStringMap(v.sessionOptions) &&
  isOptStringMap(v.chatSessionOptions) &&
  isNullableStr(v.agentArgs)

export const parseLaunchAgentSessionContinuationRequest = (
  v: unknown
): LaunchAgentSessionContinuationInPrimaryRequest | null => (isContinuationReq(v) ? v : null)

const isFixChecksReq = (v: unknown): v is StartFixChecksAgentInPrimaryRequest =>
  isRecord(v) &&
  isStr(v.repoId) &&
  isStr(v.basePrompt) &&
  isStr(v.launchSource) &&
  isNullableStr(v.worktreeId) &&
  isNullableStr(v.groupId)

export const parseStartFixChecksAgentRequest = (
  v: unknown
): StartFixChecksAgentInPrimaryRequest | null => (isFixChecksReq(v) ? v : null)

const isSourceControlAgentReq = (v: unknown): v is LaunchSourceControlAgentInPrimaryRequest =>
  isRecord(v) &&
  isTuiAgent(v.agent) &&
  isStr(v.worktreeId) &&
  isStr(v.prompt) &&
  isStr(v.launchSource) &&
  (v.promptDelivery === 'auto-submit' ||
    v.promptDelivery === 'draft' ||
    v.promptDelivery === 'submit-after-ready') &&
  isNullableStr(v.groupId) &&
  (v.placementWorkspaceId === undefined || isStr(v.placementWorkspaceId)) &&
  isOptStr(v.initialCwd) &&
  isOptStr(v.agentArgs) &&
  isOptStr(v.actionAgentArgs) &&
  isOptStringMap(v.sessionOptions) &&
  isOptStringMap(v.chatSessionOptions) &&
  isOptHostId(v.selectedExecutionHostId)

export const parseLaunchSourceControlAgentRequest = (
  v: unknown
): LaunchSourceControlAgentInPrimaryRequest | null => (isSourceControlAgentReq(v) ? v : null)

const isBotHomeRef = (v: unknown): boolean =>
  isRecord(v) && isStr(v.folderWorkspaceId) && isHostId(v.hostId)

const isRevealBotChatReq = (v: unknown): v is RevealBotChatInPrimaryRequest =>
  isRecord(v) &&
  ((v.kind === 'tab' && isBotHomeRef(v.bot) && isStr(v.sessionId)) ||
    (v.kind === 'session' &&
      isBotHomeRef(v.bot) &&
      isRecord(v.bot) &&
      isStr(v.bot.id) &&
      isStr(v.sessionId) &&
      isOptStr(v.workspaceId)) ||
    (v.kind === 'chat-row' &&
      isBotHomeRef(v.bot) &&
      isRecord(v.bot) &&
      isStr(v.bot.id) &&
      isStr(v.bot.name) &&
      isRecord(v.chat) &&
      isStr(v.chat.chatId) &&
      isOptStr(v.workspaceId)))

export const parseRevealBotChatRequest = (v: unknown): RevealBotChatInPrimaryRequest | null =>
  isRevealBotChatReq(v) ? v : null

const isRevealWorkerReq = (v: unknown): v is RevealOrchestrationWorkerInPrimaryRequest =>
  isRecord(v) &&
  ((v.kind === 'worker' &&
    isRecord(v.worker) &&
    typeof v.worker.dispatchId === 'string' &&
    typeof v.worker.title === 'string' &&
    (isStr(v.worker.dispatchId) || (isStr(v.worker.chatSessionId) && isStr(v.worker.worktreeId))) &&
    isRuntimeTarget(v.target)) ||
    (v.kind === 'pane' &&
      isStr(v.workspaceId) &&
      isNullableStr(v.paneKey) &&
      (v.hostId === undefined ||
        (typeof v.hostId === 'string' && v.hostId.startsWith('runtime:')))))

export const parseRevealOrchestrationWorkerRequest = (
  v: unknown
): RevealOrchestrationWorkerInPrimaryRequest | null => (isRevealWorkerReq(v) ? v : null)

const isOpenBotAutomationReq = (v: unknown): v is OpenBotAutomationInPrimaryRequest =>
  isRecord(v) &&
  ((v.kind === 'run' &&
    isHostId(v.hostId) &&
    isStr(v.automationId) &&
    (v.runId === null || isStr(v.runId))) ||
    (v.kind === 'list' && isRecord(v.bot) && isStr(v.bot.id) && isHostId(v.bot.hostId)))

export const parseOpenBotAutomationRequest = (
  v: unknown
): OpenBotAutomationInPrimaryRequest | null => (isOpenBotAutomationReq(v) ? v : null)
