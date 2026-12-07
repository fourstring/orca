import type { OrcaWindowId } from './window-descriptor-types'

export type GlobalAgentKind = 'tui-terminal' | 'structured-chat'

export type GlobalAgentActivityState = 'idle' | 'working' | 'waiting' | 'blocked' | 'exited'

export type GlobalAgentTargetRecord = {
  targetKey: string
  hostWindowId: OrcaWindowId
  worktreeId: string
  workspaceLabel: string
  branchName: string | null
  executionHostId: string | null
  kind: GlobalAgentKind
  agentId: string
  displayTitle: string
  tabId: string
  paneId: string | null
  sessionId: string | null
  activityState: GlobalAgentActivityState
  inputBlockedReason: string | null
  lastActiveAt: number
}

export type CrossWindowSelectionDeliveryMode = 'add-to-chat' | 'send'

export type FormattedEditorSelectionPayload = {
  formattedPrompt: string
  relativeFilePath: string
  startLine: number
  endLine: number
  side?: 'original' | 'modified'
  sourceWorktreeId: string | null
  executionHostId: string | null
  truncated: boolean
  byteLength: number
}

export type AgentSelectionDeliveryErrorCode =
  | 'AGENT_INPUT_BLOCKED'
  | 'AGENT_TARGET_NOT_FOUND'
  | 'HANDLER_ERROR'

export type DeliverAgentSelectionRequest = {
  targetKey: string
  mode: CrossWindowSelectionDeliveryMode
  selection: FormattedEditorSelectionPayload
  sourceWindowId?: OrcaWindowId
}

export type DeliverAgentSelectionResult =
  | {
      ok: true
      targetKey: string
      mode: CrossWindowSelectionDeliveryMode
    }
  | {
      ok: false
      errorCode: AgentSelectionDeliveryErrorCode
      reason: string
      targetKey?: string
    }

export type LaunchAgentWithSelectionRequest = {
  worktreeId: string
  executionHostId: string | null
  agentId: string
  mode: CrossWindowSelectionDeliveryMode
  selection: FormattedEditorSelectionPayload
  groupId?: string
  sourceWindowId?: OrcaWindowId
}

export type LaunchAgentWithSelectionResult =
  | {
      ok: true
      mode: CrossWindowSelectionDeliveryMode
      tabId?: string | null
      surfaceKind?: 'local-terminal' | 'local-chat' | 'host-published'
    }
  | {
      ok: false
      errorCode: AgentSelectionDeliveryErrorCode
      reason: string
    }
