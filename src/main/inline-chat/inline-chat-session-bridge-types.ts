import type { AgentChatPermissionChoice } from '../../shared/agent-launch/permissions/agent-chat-permission-mode'
import type { OrcaChatDeleteResult } from '../../shared/agent-session/chat-deletion/orca-chat-delete'
import type { AgentSessionRecord } from '../../shared/agent-session/lifecycle/agent-session-record'
import type { StructuredAgentSessionFirstMessage } from '../../shared/agent-session/lifecycle/operations/structured-agent-session-create'
import type { StructuredAgentId } from '../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import type { AgentSessionExecutionOptions } from '../../shared/agent-session/options/protocol/agent-session-execution-options'
import type { InlineChatSeedContext } from '../../shared/inline-chat/inline-chat-turn-prompt'
import type { InlineChatDeleteRefusedReason } from '../../shared/inline-chat/inline-chat-types'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import type { StructuredAgentSessionCaller } from '../native-chat/agent-session-wire/host/structured-agent-session-host-types'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import type { InlineChatDatabaseClient } from './db-worker/inline-chat-db-client-interface'
import type { InlineChatObservedHost } from './inline-chat-host-observer'
import type { InlineChatSessionDeleteFence } from './inline-chat-session-rollback'

import type {
  CreateInlineChatAnchorInput,
  DeleteAnchorResult,
  DeleteThreadResult,
  InlineChatAnchorRecord,
  InlineChatThreadRecord
} from './inline-chat-database-types'

export type InlineChatSessionBridgeDeps = {
  db: InlineChatDatabaseClient
  runtime: OrcaRuntimeService
  ensureHost: () => Promise<StructuredAgentSessionHost>
  getHost?: () => InlineChatObservedHost | null
  isDisposed?: () => boolean
  deleteOrcaChat?: (
    sessionId: string,
    fence?: InlineChatSessionDeleteFence
  ) => Promise<OrcaChatDeleteResult>
  domainDbPath?: string
  formatDeliveredInstructionsContext?: (record: AgentSessionRecord) => string
  now?: () => number
  logger?: Pick<Console, 'warn'>
}

export type CreateInlineChatRootThreadTarget =
  | { kind: 'new-anchor'; anchor: CreateInlineChatAnchorInput }
  | { kind: 'existing-anchor'; anchorId: string; remoteKeys?: readonly string[] }

export type CreateInlineChatRootThreadInput = {
  target: CreateInlineChatRootThreadTarget
  worktree: string
  currentWorkspaceId: string
  currentWorktreeIdentityKey: string
  agent: StructuredAgentId
  caller?: StructuredAgentSessionCaller
  permissionMode?: AgentChatPermissionChoice
  options?: Readonly<Record<string, string>>
  selection?: AgentSessionExecutionOptions
  optionsMode?: 'replace-model-selection'
  firstMessage?: StructuredAgentSessionFirstMessage
  title?: string
  sessionId?: string
  threadId?: string
  clientOperationId?: string
  signal?: AbortSignal
}

export type InlineChatCreatedThreadResult = {
  anchor: InlineChatAnchorRecord
  remoteKeys: string[]
  thread: InlineChatThreadRecord
  reusedAnchor: boolean
  sessionId: string
  agentId: StructuredAgentId
  supportsPermissionMode: boolean
  permissionMode: AgentChatPermissionChoice | undefined
  replayed: boolean
}

export type ForkInlineChatThreadInput = {
  worktree: string
  currentWorkspaceId: string
  currentWorktreeIdentityKey: string
  sourceThreadId: string
  throughItemId: string
  caller?: StructuredAgentSessionCaller
  title?: string
  remoteKeys?: readonly string[]
  inheritDeliveredInstructions?: boolean
  expectedInstructionsKey?: string
  sessionId?: string
  threadId?: string
  clientOperationId?: string
  signal?: AbortSignal
}

export type InlineChatForkedThreadResult = {
  anchor: InlineChatAnchorRecord
  remoteKeys: string[]
  thread: InlineChatThreadRecord
  sessionId: string
  agentId: StructuredAgentId
  supportsPermissionMode: boolean
  replayed: boolean
}

export type BranchInlineChatInWorkspaceInput = {
  worktree: string
  currentWorkspaceId: string
  currentWorktreeIdentityKey: string
  sourceThreadId: string
  throughItemId?: string | null
  agent?: StructuredAgentId
  caller?: StructuredAgentSessionCaller
  permissionMode?: AgentChatPermissionChoice
  options?: Readonly<Record<string, string>>
  selection?: AgentSessionExecutionOptions
  optionsMode?: 'replace-model-selection'
  title?: string
  remoteKeys?: readonly string[]
  maxPriorConversationBytes?: number
  sessionId?: string
  threadId?: string
  clientOperationId?: string
  signal?: AbortSignal
}

export type InlineChatBranchedThreadResult = InlineChatForkedThreadResult & {
  permissionMode: AgentChatPermissionChoice | undefined
  seedContext: InlineChatSeedContext
  seedTruncated: boolean
}

export type InlineChatBridgeDeleteThreadResult =
  | { outcome: 'deleted'; deletedAnchorId?: string; deletedThread: DeleteThreadResult | null }
  | { outcome: 'refused'; reason: InlineChatDeleteRefusedReason }

export type InlineChatBridgeDeleteAnchorResult =
  | { outcome: 'deleted'; deletedAnchorId?: string; deletedAnchor: DeleteAnchorResult | null }
  | {
      outcome: 'refused'
      reason: InlineChatDeleteRefusedReason
      partiallyDeletedThreads: DeleteThreadResult[]
    }
