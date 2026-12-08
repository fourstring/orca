import type { TuiAgent } from '../../../shared/agent-launch/catalog/tui-agent'
import type { AiVaultSession } from '../../../shared/ai-vault/contracts/ai-vault-types'
import type { Bot } from '../../../shared/bot-types'
import type { BotChatTreeChat } from '../../../shared/bots/bot-chat-tree'
import type { ExecutionHostId } from '../../../shared/execution-host/execution-host'
import type { GitHubWorkItem } from '../../../shared/github/work-items/work-item-types'
import type { OrchestrationSessionWorker } from '../../../shared/orchestration-session-workers'
import type { RuntimeClientTarget } from '../../../shared/remote-runtime/host-catalog/runtime-client-target'
import type { LaunchSource } from '../../../shared/telemetry/schemas/telemetry-property-schemas'
import type { WorkspaceSource as WorkspaceCreateTelemetrySource } from '../../../shared/workspace/creation/workspace-source'
import type { LocalhostWorktreeLabelRoute } from '../../../shared/workspace/ports/localhost-worktree-labels'
import type { WorkspacePort } from '../../../shared/workspace/ports/workspace-ports'
import type { AgentLaunchChoice } from '@/lib/agent-session/launch/routing/agent-menu-selection'
import type { AutomationListBotFilter } from '@/store/slices/ui/automations-page-location'

export const RIGHT_SIDEBAR_DELEGATION_NAMESPACE = 'rightSidebarDelegation'

export type PrimaryDelegationActionResult = {
  ok: boolean
  message?: string
  alreadyNotified?: boolean
}

export type OpenFileInPrimaryBrowserRequest = {
  filePath: string
  worktreeId: string
  placementWorkspaceId?: string
  fileExecutionHostId?: ExecutionHostId
}

export type OpenFileInPrimaryBrowserResult = { ok: true } | { ok: false; message: string }

export type OpenWorkspaceUrlInPrimaryBrowserRequest = {
  workspaceId: string
  url: string
  title?: string
}

export type OpenWorkspaceUrlInPrimaryBrowserResult = { ok: true } | { ok: false; message: string }

export type OpenWorkspacePortInPrimaryBrowserRequest = {
  port: WorkspacePort
  activeWorktreeId?: string | null
  runtimeTarget: RuntimeClientTarget | null
  localhostLabelRoute?: LocalhostWorktreeLabelRoute | null
}

export type OpenWorkspacePortInPrimaryBrowserResult = { ok: true } | { ok: false; reason: string }

export type OpenTerminalAtPathInPrimaryRequest = {
  worktreeId: string
  startupCwd: string
}

export type OpenAddProjectFromFolderInPrimaryRequest = {
  modalData: Record<string, unknown> | undefined
}

export type ActivateWorkspaceInPrimaryRequest = {
  worktreeId: string
  executionHostId?: ExecutionHostId
  revealInSidebar?: boolean
}

export type VaultJumpToOriginalPaneResult = {
  ok?: boolean
  opened: boolean
  missingPane?: boolean
  message?: string
}

export type VaultResumeSessionMode = 'resume' | 'new-cli' | 'new-chat'

export type VaultResumeSessionInPrimaryRequest = {
  session: AiVaultSession
  targetWorktreeId?: string
  mode: VaultResumeSessionMode
}

export type LaunchAgentPromptInPrimaryRequest = {
  agent: TuiAgent
  worktreeId: string
  prompt: string
  promptDelivery?: 'draft' | 'submit-after-ready'
  initialCwd?: string | null
  launchSource?: LaunchSource
  sessionOptions?: Readonly<Record<string, string>>
  chatSessionOptions?: Readonly<Record<string, string>>
  agentArgs?: string | null
}

export type LaunchAgentSessionContinuationInPrimaryRequest = {
  agent: TuiAgent
  prompt: string
  worktreeId: string
  groupId?: string | null
  initialCwd?: string | null
  launchChoice?: AgentLaunchChoice
  launchSource: LaunchSource
  sessionOptions?: Readonly<Record<string, string>>
  chatSessionOptions?: Readonly<Record<string, string>>
  agentArgs?: string | null
}

export type StartFixChecksAgentInPrimaryRequest = {
  repoId: string
  basePrompt: string
  item?: GitHubWorkItem
  worktreeId?: string | null
  groupId?: string | null
  launchSource: LaunchSource
  telemetrySource?: WorkspaceCreateTelemetrySource
}

export type LaunchAgentStartedResult = {
  ok: boolean
  started: boolean
  message?: string
  alreadyNotified?: boolean
}

export type LaunchSourceControlAgentInPrimaryRequest = {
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
}

export type LaunchSourceControlAgentInPrimaryResult = {
  ok: boolean
  accepted: boolean
  delivered: boolean
  failureNotified: boolean
  backgroundWorkspaceId?: string
  message?: string
}

export type RevealBotChatInPrimaryRequest =
  | {
      kind: 'tab'
      bot: Pick<Bot, 'folderWorkspaceId'> & { readonly hostId: ExecutionHostId }
      sessionId: string
    }
  | {
      kind: 'session'
      bot: Pick<Bot, 'folderWorkspaceId'> & {
        readonly hostId: ExecutionHostId
        readonly id: string
      }
      sessionId: string
      workspaceId?: string
    }
  | {
      kind: 'chat-row'
      bot: Bot
      chat: BotChatTreeChat
      workspaceId?: string
    }

export type RevealBotChatInPrimaryResult = {
  ok: boolean
  opened?: boolean
  message?: string
  alreadyNotified?: boolean
}

export type RevealOrchestrationWorkerInPrimaryRequest =
  | {
      kind: 'worker'
      worker: Pick<
        OrchestrationSessionWorker,
        'dispatchId' | 'title' | 'worktreeId' | 'chatSessionId'
      > &
        Partial<Pick<OrchestrationSessionWorker, 'host'>>
      target: RuntimeClientTarget
    }
  | {
      kind: 'pane'
      workspaceId: string
      paneKey: string | null
      hostId?: `runtime:${string}`
    }

export type OpenBotAutomationInPrimaryRequest =
  | {
      kind: 'run'
      hostId: ExecutionHostId
      automationId: string
      runId: string | null
    }
  | {
      kind: 'list'
      bot: AutomationListBotFilter
    }
