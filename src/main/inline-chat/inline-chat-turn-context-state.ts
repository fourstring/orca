import { createHash } from 'node:crypto'
import type { AgentJournalMessageItem } from '../../shared/agent-session/journal/agent-session-journal-types'
import type { AgentSessionRecord } from '../../shared/agent-session/lifecycle/agent-session-record'
import {
  agentSessionProviderHandleChainHead,
  type AgentSessionProviderHandleChain
} from '../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import { agentSessionProviderHandleRoot } from '../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle-encoding'
import { messageWords } from '../../shared/agent-session/lifecycle/stopping/agent-session-stopped-history'
import type {
  InlineChatReferencedTurn,
  InlineChatSeedContext
} from '../../shared/inline-chat/inline-chat-turn-prompt'
import type { ResolvedInlineAnchorStatus } from '../../shared/inline-chat/inline-chat-types'
import type { InlineChatAnchorRecord, InlineChatThreadRecord } from './inline-chat-database-types'

export const DEFAULT_INLINE_CHAT_INITIAL_TITLE_MAX_CHARS = 60

export type InlineChatDeliveredInstructionsContext = {
  provider: string
  providerContextBoundary: string | null
  rewind: string | number | null
  handleRootId: string | null
}

export type InlineChatInstructionsKeyInput = {
  anchorId: string
  statusKind: ResolvedInlineAnchorStatus['kind']
  anchorFilePath: string
  startLine: number
  startCol: number
  endLine: number
  endCol: number
  selectedLinesSha256: string
  reanchorEpoch: number
  seedContextHash: string
}

export type InlineChatInstructionsSendReason =
  | 'key-mismatch'
  | 'missing-context'
  | 'provider-changed'
  | 'context-boundary-changed'
  | 'rewind-changed'
  | 'handle-root-changed'
  | 'handle-chain-lost'
  | 'host-held-key-mismatch'

export type InlineChatInstructionsDeliveryInput = {
  targetKey: string
  currentContext: InlineChatDeliveredInstructionsContext
  persistedKey: string | null
  persistedContext: InlineChatDeliveredInstructionsContext | null
  hostHeldKey?: string | null
}

export type InlineChatInstructionsDeliveryDecision =
  | { decision: 'send'; reason: InlineChatInstructionsSendReason }
  | { decision: 'backfill-handle-root'; nextContext: InlineChatDeliveredInstructionsContext }
  | { decision: 'skip' }

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function extractActiveChainHeadHandleRootId(
  providerHandleChain: AgentSessionProviderHandleChain | null | undefined
): string | null {
  if (!providerHandleChain || providerHandleChain.length === 0) {
    return null
  }
  const head = agentSessionProviderHandleChainHead(providerHandleChain)
  return head?.handle ? agentSessionProviderHandleRoot(head.handle) : null
}

export function formatInlineChatRewindFingerprint(
  rewind: AgentSessionRecord['rewind']
): string | null {
  return rewind ? `${rewind.operationId}:${rewind.phase}` : null
}

export function buildInlineChatDeliveredInstructionsContext(
  record: Pick<
    AgentSessionRecord,
    'provider' | 'providerContextBoundary' | 'rewind' | 'providerHandleChain'
  >
): InlineChatDeliveredInstructionsContext {
  return {
    provider: record.provider,
    providerContextBoundary: record.providerContextBoundary?.operationId ?? null,
    rewind: formatInlineChatRewindFingerprint(record.rewind),
    handleRootId: extractActiveChainHeadHandleRootId(record.providerHandleChain)
  }
}

export function serializeInlineChatDeliveredInstructionsContext(
  context: InlineChatDeliveredInstructionsContext
): string {
  return JSON.stringify({
    provider: context.provider,
    providerContextBoundary: context.providerContextBoundary,
    rewind: context.rewind,
    handleRootId: context.handleRootId
  })
}

export function parseInlineChatDeliveredInstructionsContext(
  raw: string | null
): InlineChatDeliveredInstructionsContext | null {
  if (!raw) {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null
  }
  const candidate = parsed as Record<string, unknown>
  const { provider, providerContextBoundary, rewind, handleRootId } = candidate
  const validBoundary =
    providerContextBoundary === null || typeof providerContextBoundary === 'string'
  const validRewind =
    rewind === null ||
    typeof rewind === 'string' ||
    (typeof rewind === 'number' && Number.isFinite(rewind))
  const validHandleRootId = handleRootId === null || typeof handleRootId === 'string'
  if (
    typeof provider !== 'string' ||
    provider.length === 0 ||
    !validBoundary ||
    !validRewind ||
    !validHandleRootId
  ) {
    return null
  }
  return {
    provider,
    providerContextBoundary,
    rewind,
    handleRootId
  }
}

export function computeInlineChatSeedContextHash(seedContextJson: string | null): string {
  return seedContextJson ? sha256Hex(seedContextJson) : ''
}

export function computeInlineChatInstructionsKey(input: InlineChatInstructionsKeyInput): string {
  return sha256Hex(
    JSON.stringify([
      input.anchorId,
      input.statusKind,
      input.anchorFilePath,
      input.startLine,
      input.startCol,
      input.endLine,
      input.endCol,
      input.selectedLinesSha256,
      input.reanchorEpoch,
      input.seedContextHash
    ])
  )
}

export function defaultInlineChatAnchorResolution(
  anchor: InlineChatAnchorRecord
): ResolvedInlineAnchorStatus {
  if (anchor.anchorKind === 'uncommitted' && anchor.uncommittedState === 'orphaned') {
    return { kind: 'unanchored', reason: 'uncommitted-modified' }
  }
  return {
    kind: 'anchored',
    currentStartLine: anchor.startLine,
    currentStartCol: anchor.startCol,
    currentEndLine: anchor.endLine,
    currentEndCol: anchor.endCol
  }
}

export function computeInlineChatAnchorInstructionsKey(
  anchor: InlineChatAnchorRecord,
  thread: Pick<InlineChatThreadRecord, 'seedContextJson'>,
  statusKind: ResolvedInlineAnchorStatus['kind'] = defaultInlineChatAnchorResolution(anchor).kind
): string {
  return computeInlineChatInstructionsKey({
    anchorId: anchor.id,
    statusKind,
    anchorFilePath: anchor.anchorFilePath,
    startLine: anchor.startLine,
    startCol: anchor.startCol,
    endLine: anchor.endLine,
    endCol: anchor.endCol,
    selectedLinesSha256: anchor.selectedLinesSha256,
    reanchorEpoch: anchor.reanchoredHistory.length,
    seedContextHash: computeInlineChatSeedContextHash(thread.seedContextJson)
  })
}

export function isSameInlineChatNonHandleContext(
  left: InlineChatDeliveredInstructionsContext,
  right: InlineChatDeliveredInstructionsContext
): boolean {
  return (
    left.provider === right.provider &&
    left.providerContextBoundary === right.providerContextBoundary &&
    left.rewind === right.rewind
  )
}

export function evaluateInlineChatInstructionsDelivery(
  input: InlineChatInstructionsDeliveryInput
): InlineChatInstructionsDeliveryDecision {
  const { targetKey, currentContext, persistedKey, persistedContext, hostHeldKey } = input
  if (persistedKey !== targetKey) {
    return { decision: 'send', reason: 'key-mismatch' }
  }
  if (persistedContext === null) {
    return { decision: 'send', reason: 'missing-context' }
  }
  if (persistedContext.provider !== currentContext.provider) {
    return { decision: 'send', reason: 'provider-changed' }
  }
  if (persistedContext.providerContextBoundary !== currentContext.providerContextBoundary) {
    return { decision: 'send', reason: 'context-boundary-changed' }
  }
  if (persistedContext.rewind !== currentContext.rewind) {
    return { decision: 'send', reason: 'rewind-changed' }
  }
  if (
    persistedContext.handleRootId !== null &&
    currentContext.handleRootId !== null &&
    persistedContext.handleRootId !== currentContext.handleRootId
  ) {
    return { decision: 'send', reason: 'handle-root-changed' }
  }
  if (persistedContext.handleRootId !== null && currentContext.handleRootId === null) {
    return { decision: 'send', reason: 'handle-chain-lost' }
  }
  if (hostHeldKey !== undefined && hostHeldKey !== null && hostHeldKey !== targetKey) {
    return { decision: 'send', reason: 'host-held-key-mismatch' }
  }
  // P1-beta: handleRootId null -> X on the same session reflects the first chain link forged during turn 1.
  if (persistedContext.handleRootId === null && currentContext.handleRootId !== null) {
    return {
      decision: 'backfill-handle-root',
      nextContext: {
        ...persistedContext,
        handleRootId: currentContext.handleRootId
      }
    }
  }
  return { decision: 'skip' }
}

function isReferencedTurn(value: unknown): value is InlineChatReferencedTurn {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const candidate = value as Record<string, unknown>
  return (
    (candidate.role === 'user' || candidate.role === 'assistant') &&
    typeof candidate.text === 'string'
  )
}

export function parseInlineChatSeedContext(raw: string | null): InlineChatSeedContext | null {
  if (!raw) {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null
  }
  const candidate = parsed as Record<string, unknown>
  const { sourceWorkspaceId, sourceWorktreeIdentityKey, sourceThreadId, throughItemId, turns } =
    candidate
  if (
    typeof sourceWorkspaceId !== 'string' ||
    typeof sourceWorktreeIdentityKey !== 'string' ||
    typeof sourceThreadId !== 'string' ||
    (throughItemId !== null && typeof throughItemId !== 'string') ||
    !Array.isArray(turns) ||
    !turns.every(isReferencedTurn)
  ) {
    return null
  }
  return {
    sourceWorkspaceId,
    sourceWorktreeIdentityKey,
    sourceThreadId,
    throughItemId,
    turns: turns.map((turn) => ({ role: turn.role, text: turn.text }))
  }
}

export function deriveInlineChatInitialTitle(
  message: AgentJournalMessageItem,
  maxChars: number = DEFAULT_INLINE_CHAT_INITIAL_TITLE_MAX_CHARS
): string | null {
  const normalized = messageWords(message).replace(/\s+/g, ' ').trim()
  if (normalized.length === 0) {
    return null
  }
  const cap = Number.isFinite(maxChars) ? Math.max(1, Math.floor(maxChars)) : 60
  const chars = [...normalized]
  return chars.length <= cap ? normalized : chars.slice(0, cap).join('').trimEnd()
}
