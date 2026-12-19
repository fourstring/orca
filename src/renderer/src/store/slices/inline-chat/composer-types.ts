import type { NativeChatAgent } from '../../../../../shared/agent-launch/permissions/agent-chat-permission-support'
import type { AgentChatPermissionMode } from '../../../../../shared/agent-launch/permissions/agent-chat-permission-mode'

export type InlineChatSurfaceKind =
  | 'monaco-file'
  | 'monaco-diff-original'
  | 'monaco-diff-modified'
  | 'rich-markdown'
  | 'markdown-preview'

export type InlineChatAnchorRect = { top: number; left: number; width: number; height: number }

export type InlineChatRecovery = {
  text: string
  paths: string[]
  uploadedPaths?: string[]
  error?: string
}

export type InlineChatComposerState = InlineChatRecovery & {
  selection?: { start: number; end: number; direction: 'forward' | 'backward' | 'none' }
  agent: NativeChatAgent
  permission: AgentChatPermissionMode
  model?: string
  options?: Record<string, string>
  delegated?: readonly string[]
  attempt?: {
    clientOperationId: string
    clientMessageId: string
    pending: boolean
    error?: string
    recovered?: InlineChatRecovery
  }
}
