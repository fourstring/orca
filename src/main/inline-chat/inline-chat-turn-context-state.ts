import type { AgentSessionRecord } from '../../shared/agent-session/lifecycle/agent-session-record'
import {
  agentSessionProviderHandleChainHead,
  type AgentSessionProviderHandleChain
} from '../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import { agentSessionProviderHandleRoot } from '../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle-encoding'
import { parseJsonRecord } from './inline-chat-turn-context-key'

export type InlineChatDeliveredInstructionsContext = {
  provider: string
  providerContextBoundary: string | null
  rewind: string | number | null
  handleRootId: string | null
  /** Runtime lease fence when instructions were delivered; binds handleRootId === null to one process. */
  deliveredFence?: number | null
}

export type InlineChatInstructionsSendReason =
  | 'key-mismatch'
  | 'missing-context'
  | 'provider-changed'
  | 'context-boundary-changed'
  | 'rewind-changed'
  | 'handle-root-changed'
  | 'handle-chain-lost'
  | 'process-fence-changed'
  | 'host-held-key-mismatch'

export type InlineChatInstructionsDeliveryInput = {
  targetKey: string
  currentContext: InlineChatDeliveredInstructionsContext
  persistedKey: string | null
  persistedContext: InlineChatDeliveredInstructionsContext | null
  hostHeldKey?: string | null
  /** True only when the chain is a single unreplaced root, guarding P1-beta null -> X backfill. */
  canBackfillHandleRoot?: boolean
  /** Runtime fence at which the active chain head link was minted (guards null -> X backfill). */
  currentHeadMintedAtFence?: number | null
  /** Current session lease runtimeFence (guards null -> null across process restarts). */
  currentLeaseFence?: number | null
}

export type InlineChatInstructionsDeliveryDecision =
  | { decision: 'send'; reason: InlineChatInstructionsSendReason }
  | { decision: 'backfill-handle-root'; nextContext: InlineChatDeliveredInstructionsContext }
  | { decision: 'skip' }

export function extractActiveChainHeadHandleRootId(
  providerHandleChain: AgentSessionProviderHandleChain | null | undefined
): string | null {
  if (!providerHandleChain || providerHandleChain.length === 0) {
    return null
  }
  const head = agentSessionProviderHandleChainHead(providerHandleChain)
  return head?.handle ? agentSessionProviderHandleRoot(head.handle) : null
}

export function extractActiveChainHeadMintedAtFence(
  providerHandleChain: AgentSessionProviderHandleChain | null | undefined
): number | null {
  if (!providerHandleChain || providerHandleChain.length === 0) {
    return null
  }
  return agentSessionProviderHandleChainHead(providerHandleChain)?.mintedAtFence ?? null
}

/** True iff every link shares the active head root and no link marks replacement, supersession, or fork. */
export function isUnreplacedSingleRootChain(
  providerHandleChain: AgentSessionProviderHandleChain | null | undefined
): boolean {
  if (!providerHandleChain || providerHandleChain.length === 0) {
    return false
  }
  const headRoot = extractActiveChainHeadHandleRootId(providerHandleChain)
  if (headRoot === null) {
    return false
  }
  return providerHandleChain.every(
    (link) =>
      link.replaces === undefined &&
      link.supersedesKey === undefined &&
      link.forkedFromKey === undefined &&
      agentSessionProviderHandleRoot(link.handle) === headRoot
  )
}

export const formatInlineChatRewindFingerprint = (
  rewind: AgentSessionRecord['rewind']
): string | null => (rewind ? `${rewind.operationId}:${rewind.phase}` : null)

export function buildInlineChatDeliveredInstructionsContext(
  record: Pick<
    AgentSessionRecord,
    'provider' | 'providerContextBoundary' | 'rewind' | 'providerHandleChain'
  > & { lease?: Pick<AgentSessionRecord['lease'], 'runtimeFence'> }
): InlineChatDeliveredInstructionsContext {
  const deliveredFence = record.lease?.runtimeFence
  return {
    provider: record.provider,
    providerContextBoundary: record.providerContextBoundary?.operationId ?? null,
    rewind: formatInlineChatRewindFingerprint(record.rewind),
    handleRootId: extractActiveChainHeadHandleRootId(record.providerHandleChain),
    ...(deliveredFence !== undefined ? { deliveredFence } : {})
  }
}

export function serializeInlineChatDeliveredInstructionsContext(
  context: InlineChatDeliveredInstructionsContext
): string {
  const { provider, providerContextBoundary, rewind, handleRootId, deliveredFence } = context
  return JSON.stringify(
    deliveredFence === undefined
      ? { provider, providerContextBoundary, rewind, handleRootId }
      : { provider, providerContextBoundary, rewind, handleRootId, deliveredFence }
  )
}

export function parseInlineChatDeliveredInstructionsContext(
  raw: string | null
): InlineChatDeliveredInstructionsContext | null {
  const parsed = parseJsonRecord(raw)
  if (!parsed) {
    return null
  }
  const { provider, providerContextBoundary, rewind, handleRootId, deliveredFence } = parsed
  const validBoundary =
    providerContextBoundary === null || typeof providerContextBoundary === 'string'
  const validRewind =
    rewind === null ||
    typeof rewind === 'string' ||
    (typeof rewind === 'number' && Number.isFinite(rewind))
  const validHandleRootId = handleRootId === null || typeof handleRootId === 'string'
  const validFence =
    deliveredFence === undefined ||
    deliveredFence === null ||
    (typeof deliveredFence === 'number' && Number.isSafeInteger(deliveredFence))
  if (
    typeof provider !== 'string' ||
    provider.length === 0 ||
    !validBoundary ||
    !validRewind ||
    !validHandleRootId ||
    !validFence
  ) {
    return null
  }
  return {
    provider,
    providerContextBoundary,
    rewind,
    handleRootId,
    ...(deliveredFence !== undefined ? { deliveredFence } : {})
  }
}

export const isSameInlineChatNonHandleContext = (
  left: InlineChatDeliveredInstructionsContext,
  right: InlineChatDeliveredInstructionsContext
): boolean =>
  left.provider === right.provider &&
  left.providerContextBoundary === right.providerContextBoundary &&
  left.rewind === right.rewind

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
  const { handleRootId: persistedRoot } = persistedContext
  const { handleRootId: currentRoot } = currentContext
  if (persistedRoot !== null && currentRoot !== null && persistedRoot !== currentRoot) {
    return { decision: 'send', reason: 'handle-root-changed' }
  }
  if (persistedRoot !== null && currentRoot === null) {
    return { decision: 'send', reason: 'handle-chain-lost' }
  }
  if (hostHeldKey !== undefined && hostHeldKey !== null && hostHeldKey !== targetKey) {
    return { decision: 'send', reason: 'host-held-key-mismatch' }
  }
  const deliveredFence = persistedContext.deliveredFence ?? null
  if (persistedRoot === null && currentRoot !== null) {
    const fenceMatches =
      deliveredFence === null ||
      input.currentHeadMintedAtFence === undefined ||
      input.currentHeadMintedAtFence === null ||
      input.currentHeadMintedAtFence === deliveredFence
    return input.canBackfillHandleRoot === true && fenceMatches
      ? {
          decision: 'backfill-handle-root',
          nextContext: { ...persistedContext, handleRootId: currentRoot }
        }
      : { decision: 'send', reason: 'handle-root-changed' }
  }
  const currentLeaseFence = input.currentLeaseFence ?? currentContext.deliveredFence ?? null
  if (
    persistedRoot === null &&
    currentRoot === null &&
    deliveredFence !== null &&
    currentLeaseFence !== null &&
    currentLeaseFence !== deliveredFence
  ) {
    return { decision: 'send', reason: 'process-fence-changed' }
  }
  return { decision: 'skip' }
}
