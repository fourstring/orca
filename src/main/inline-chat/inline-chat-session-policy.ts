import {
  AGENT_CHAT_PERMISSION_MODE_OPTION_ID,
  type AgentChatPermissionChoice
} from '../../shared/agent-launch/permissions/agent-chat-permission-mode'
import {
  agentChatPermissionModes,
  chatAsksNoApprovals,
  savedChatPermissionMode
} from '../../shared/agent-launch/permissions/agent-chat-permission-support'
import type { AgentSessionRecord } from '../../shared/agent-session/lifecycle/agent-session-record'
import type { StructuredAgentSessionFirstMessage } from '../../shared/agent-session/lifecycle/operations/structured-agent-session-create'
import { agentSessionProviderHandleChainHead } from '../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import { agentSessionProviderHandleRoot } from '../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle-encoding'
import {
  agentSessionExecutionOptionsRecord,
  type AgentSessionExecutionOptions
} from '../../shared/agent-session/options/protocol/agent-session-execution-options'
import { sanitizeCrossWindowSelectionText } from '../../shared/editor/selection-text-sanitization'

const MAX_DERIVED_THREAD_TITLE_CHARS = 60

export class InlineChatThreadNotFoundError extends Error {
  readonly code = 'inline_chat_thread_not_found' as const

  constructor(readonly threadId: string) {
    super(`Inline chat thread not found: ${threadId}`)
    this.name = 'InlineChatThreadNotFoundError'
  }
}

export class InlineChatCrossWorktreeForkError extends Error {
  readonly code = 'cross_worktree_fork_unsupported' as const

  constructor(
    readonly sourceThreadId: string,
    readonly sourceWorktreeIdentityKey: string,
    readonly currentWorktreeIdentityKey: string
  ) {
    super(
      `Cannot natively fork inline chat thread ${sourceThreadId} across worktrees (${sourceWorktreeIdentityKey} -> ${currentWorktreeIdentityKey}); use branchInWorkspace instead.`
    )
    this.name = 'InlineChatCrossWorktreeForkError'
  }
}

export type InlineChatPermissionConfig = {
  supportsPermissionMode: boolean
  permissionMode: AgentChatPermissionChoice | undefined
}

export type InlineChatCreateOptionsResult = InlineChatPermissionConfig & {
  options: Record<string, string> | undefined
}

export type InlineChatDeliveredInstructionsContext = {
  provider: string
  providerContextBoundary: string | null
  rewind: string | null
  handleRootId: string | null
}

type DeliveredInstructionsRecordFields = Pick<
  AgentSessionRecord,
  'provider' | 'providerHandleChain' | 'providerContextBoundary' | 'rewind'
>

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** True when the agent supports Orca chat permission modes (excludes pi/aug and unknown slugs). */
export function supportsInlineChatPermissionMode(agent: string): boolean {
  return !chatAsksNoApprovals(agent) && agentChatPermissionModes(agent) !== null
}

/** Resolve permission gating for inline-chat creation: default `'ask'` for approval agents, omit for `pi`/`aug`. */
export function resolveInlineChatPermissionConfig(
  agent: string,
  requested?: string
): InlineChatPermissionConfig {
  if (chatAsksNoApprovals(agent)) {
    return { supportsPermissionMode: false, permissionMode: undefined }
  }
  const support = agentChatPermissionModes(agent)
  if (support === null) {
    return { supportsPermissionMode: false, permissionMode: undefined }
  }
  return {
    supportsPermissionMode: true,
    permissionMode: savedChatPermissionMode(support, requested)
  }
}

/** Normalize session options and permission mode for inline-chat create/branch; omits empty maps so durable validation passes. */
export function buildInlineChatCreateOptions(input: {
  agent: string
  permissionMode?: AgentChatPermissionChoice
  options?: Readonly<Record<string, string>>
  selection?: AgentSessionExecutionOptions
}): InlineChatCreateOptionsResult {
  const requestedMode =
    input.permissionMode ?? input.options?.[AGENT_CHAT_PERMISSION_MODE_OPTION_ID]
  const permission = resolveInlineChatPermissionConfig(input.agent, requestedMode)
  const merged: Record<string, string> = {}
  const sourceOptions = input.selection
    ? agentSessionExecutionOptionsRecord(input.selection)
    : input.options
  if (sourceOptions) {
    for (const [key, value] of Object.entries(sourceOptions)) {
      if (key !== AGENT_CHAT_PERMISSION_MODE_OPTION_ID && value !== undefined) {
        merged[key] = value
      }
    }
  }
  if (permission.permissionMode !== undefined) {
    merged[AGENT_CHAT_PERMISSION_MODE_OPTION_ID] = permission.permissionMode
  }
  return {
    ...permission,
    options: Object.keys(merged).length > 0 ? merged : undefined
  }
}

export function buildInlineChatDeliveredInstructionsContext(
  record: DeliveredInstructionsRecordFields
): InlineChatDeliveredInstructionsContext {
  const head = agentSessionProviderHandleChainHead(record.providerHandleChain)
  const handleRootId = head?.handle ? agentSessionProviderHandleRoot(head.handle) : null
  return {
    provider: record.provider,
    providerContextBoundary: record.providerContextBoundary?.operationId ?? null,
    rewind: record.rewind ? `${record.rewind.operationId}:${record.rewind.phase}` : null,
    handleRootId
  }
}

/** Serialize the active provider-context fingerprint stored alongside `delivered_instructions_key`. */
export function serializeInlineChatDeliveredInstructionsContext(
  record: DeliveredInstructionsRecordFields
): string {
  return JSON.stringify(buildInlineChatDeliveredInstructionsContext(record))
}

export function parseInlineChatDeliveredInstructionsContext(
  rawJson: string | null
): InlineChatDeliveredInstructionsContext | null {
  if (!rawJson) {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(rawJson)
    if (
      !isPlainRecord(parsed) ||
      typeof parsed.provider !== 'string' ||
      !(
        parsed.providerContextBoundary === null ||
        typeof parsed.providerContextBoundary === 'string'
      ) ||
      !(parsed.rewind === null || typeof parsed.rewind === 'string') ||
      !(parsed.handleRootId === null || typeof parsed.handleRootId === 'string')
    ) {
      return null
    }
    return {
      provider: parsed.provider,
      providerContextBoundary: parsed.providerContextBoundary,
      rewind: parsed.rewind,
      handleRootId: parsed.handleRootId
    }
  } catch {
    return null
  }
}

/** True when persisted `delivered_instructions_context` still matches `record`'s provider context and active chain head. */
export function isDeliveredInstructionsContextFreshForRecord(
  rawJson: string | null,
  record: DeliveredInstructionsRecordFields
): boolean {
  const parsed = parseInlineChatDeliveredInstructionsContext(rawJson)
  if (!parsed) {
    return false
  }
  const current = buildInlineChatDeliveredInstructionsContext(record)
  if (
    parsed.provider !== current.provider ||
    parsed.providerContextBoundary !== current.providerContextBoundary ||
    parsed.rewind !== current.rewind
  ) {
    return false
  }
  return parsed.handleRootId === null || parsed.handleRootId === current.handleRootId
}

/** Derive initial thread title without invoking LLM naming (explicit title or first user prompt <= 60 codepoints). */
export function deriveInlineChatInitialTitle(
  firstMessage?: StructuredAgentSessionFirstMessage,
  explicitTitle?: string
): string {
  const trimmedExplicit = explicitTitle?.trim()
  if (trimmedExplicit) {
    return trimmedExplicit
  }
  if (!firstMessage) {
    return ''
  }
  const rawText = firstMessage.body.blocks
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join(' ')
  const collapsed = sanitizeCrossWindowSelectionText(rawText).replace(/\s+/g, ' ').trim()
  return [...collapsed].slice(0, MAX_DERIVED_THREAD_TITLE_CHARS).join('').trimEnd()
}
