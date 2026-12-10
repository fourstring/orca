import type { AgentJournalMessageItem } from '../../shared/agent-session/journal/agent-session-journal-types'
import type { AgentSessionRecord } from '../../shared/agent-session/lifecycle/agent-session-record'
import type { StructuredAgentSessionLogger } from '../native-chat/agent-session-wire/host/structured-agent-session-logger'
import type {
  StructuredAgentSessionTurnContext,
  StructuredAgentSessionTurnContextPlan
} from '../native-chat/agent-session-wire/structured-agent-session-turn-context'
import type { InlineChatDatabase } from './inline-chat-database'
import type { InlineChatAnchorRecord, InlineChatThreadRecord } from './inline-chat-database-types'
import {
  buildInlineChatAnchorTurnPrompt,
  computeInlineChatAnchorInstructionsKey,
  defaultInlineChatAnchorResolution,
  isSameInlineChatAnchorSnapshot,
  type InlineChatTurnContextAnchorState
} from './inline-chat-turn-context-key'
import {
  routeStructuredAgentSessionTurnContext,
  type RouteStructuredAgentSessionTurnContextDeps
} from './inline-chat-turn-context-router'
import {
  buildInlineChatDeliveredInstructionsContext,
  evaluateInlineChatInstructionsDelivery,
  extractActiveChainHeadMintedAtFence,
  isSameInlineChatNonHandleContext,
  isUnreplacedSingleRootChain,
  parseInlineChatDeliveredInstructionsContext,
  serializeInlineChatDeliveredInstructionsContext,
  type InlineChatDeliveredInstructionsContext
} from './inline-chat-turn-context-state'

export {
  computeInlineChatAnchorInstructionsKey,
  computeInlineChatInstructionsKey,
  computeInlineChatSeedContextHash,
  DEFAULT_INLINE_CHAT_INITIAL_TITLE_MAX_CHARS,
  defaultInlineChatAnchorResolution,
  deriveInlineChatInitialTitle,
  isSameInlineChatAnchorSnapshot,
  parseInlineChatSeedContext
} from './inline-chat-turn-context-key'
export type {
  InlineChatInstructionsKeyInput,
  InlineChatTurnContextAnchorState
} from './inline-chat-turn-context-key'
export {
  buildInlineChatDeliveredInstructionsContext,
  evaluateInlineChatInstructionsDelivery,
  extractActiveChainHeadHandleRootId,
  extractActiveChainHeadMintedAtFence,
  formatInlineChatRewindFingerprint,
  isSameInlineChatNonHandleContext,
  isUnreplacedSingleRootChain,
  parseInlineChatDeliveredInstructionsContext,
  serializeInlineChatDeliveredInstructionsContext
} from './inline-chat-turn-context-state'
export type {
  InlineChatDeliveredInstructionsContext,
  InlineChatInstructionsDeliveryDecision,
  InlineChatInstructionsDeliveryInput,
  InlineChatInstructionsSendReason
} from './inline-chat-turn-context-state'
export { routeStructuredAgentSessionTurnContext }
export type { RouteStructuredAgentSessionTurnContextDeps }

export type InlineChatTurnContextDatabase = Pick<
  InlineChatDatabase,
  | 'isOpen'
  | 'readOnly'
  | 'getThreadBySessionId'
  | 'getAnchorById'
  | 'updateThreadDeliveredInstructions'
>

export type InlineChatTurnContextDeps = {
  getRecord: (sessionId: string) => AgentSessionRecord | null | undefined
  getDatabase: () => InlineChatTurnContextDatabase | null
  resolveAnchorState?: (args: {
    sessionId: string
    record: AgentSessionRecord
    thread: InlineChatThreadRecord
    anchor: InlineChatAnchorRecord
    message: AgentJournalMessageItem
    clientMessageId?: string
  }) =>
    | Promise<InlineChatTurnContextAnchorState | null | undefined>
    | InlineChatTurnContextAnchorState
    | null
    | undefined
  onHandedOver?: (sessionId: string, message: AgentJournalMessageItem) => void
  onTurnEnded?: StructuredAgentSessionTurnContext['turnEnded']
  onTurnReplied?: StructuredAgentSessionTurnContext['turnReplied']
  logger?: Pick<StructuredAgentSessionLogger, 'warn'>
  now?: () => number
}

export function createInlineChatTurnContext(
  deps: InlineChatTurnContextDeps
): StructuredAgentSessionTurnContext {
  const now = deps.now ?? Date.now

  const readThreadAndAnchor = (
    db: InlineChatTurnContextDatabase,
    sessionId: string
  ): { thread: InlineChatThreadRecord; anchor: InlineChatAnchorRecord } | null => {
    if (!db.isOpen()) {
      return null
    }
    try {
      const thread = db.getThreadBySessionId(sessionId)
      const anchor = thread ? db.getAnchorById(thread.anchorId) : null
      return thread && anchor ? { thread, anchor } : null
    } catch (error) {
      deps.logger?.warn('reading inline-chat thread/anchor for turn context failed', {
        scope: 'inline-chat-turn-context',
        sessionId,
        error
      })
      return null
    }
  }

  const persistDeliveredInstructions = (
    db: InlineChatTurnContextDatabase,
    sessionId: string,
    threadId: string,
    key: string,
    context: InlineChatDeliveredInstructionsContext
  ): void => {
    if (!db.isOpen() || db.readOnly) {
      return
    }
    try {
      db.updateThreadDeliveredInstructions(
        threadId,
        key,
        serializeInlineChatDeliveredInstructionsContext(context),
        now()
      )
    } catch (error) {
      deps.logger?.warn('persisting inline-chat delivered instructions receipt failed', {
        scope: 'inline-chat-turn-context',
        sessionId,
        threadId,
        error
      })
    }
  }

  const planTurn = async (
    sessionId: string,
    message: AgentJournalMessageItem,
    held?: string | null,
    clientMessageId?: string
  ): Promise<StructuredAgentSessionTurnContextPlan | null> => {
    const initialRecord = deps.getRecord(sessionId)
    if (!initialRecord || initialRecord.purpose !== 'inline-chat') {
      return null
    }
    const db = deps.getDatabase()
    const loaded = db ? readThreadAndAnchor(db, sessionId) : null
    if (!db || !loaded) {
      return null
    }
    let record: AgentSessionRecord = initialRecord
    let { thread, anchor } = loaded
    let resolvedState: InlineChatTurnContextAnchorState | null | undefined
    if (deps.resolveAnchorState) {
      const resolveOnce = async () => {
        const currentAnchor = anchor
        let state: InlineChatTurnContextAnchorState | null | undefined
        try {
          state = await deps.resolveAnchorState?.({
            sessionId,
            record,
            thread,
            anchor: currentAnchor,
            message,
            clientMessageId
          })
        } catch (error) {
          deps.logger?.warn('resolving inline-chat anchor state for turn context failed', {
            scope: 'inline-chat-turn-context',
            sessionId,
            error
          })
        }
        const reloaded = readThreadAndAnchor(db, sessionId)
        const nextRecord = reloaded ? deps.getRecord(sessionId) : null
        if (!reloaded || !nextRecord || nextRecord.purpose !== 'inline-chat') {
          return null
        }
        record = nextRecord
        thread = reloaded.thread
        anchor = reloaded.anchor
        return { state, unchanged: isSameInlineChatAnchorSnapshot(currentAnchor, reloaded.anchor) }
      }
      const first = await resolveOnce()
      if (!first) {
        return null
      }
      if (first.unchanged) {
        resolvedState = first.state
      } else {
        // Anchor changed during await: retry once against the fresh anchor, else drop stale view fields.
        const retry = await resolveOnce()
        if (!retry) {
          return null
        }
        resolvedState = retry.unchanged ? retry.state : null
      }
    }
    const resolution = resolvedState?.resolution ?? defaultInlineChatAnchorResolution(anchor)
    const targetKey = computeInlineChatAnchorInstructionsKey(anchor, thread, resolution.kind)
    const currentContext = buildInlineChatDeliveredInstructionsContext(record)
    const delivery = evaluateInlineChatInstructionsDelivery({
      targetKey,
      currentContext,
      persistedKey: thread.deliveredInstructionsKey,
      persistedContext: parseInlineChatDeliveredInstructionsContext(
        thread.deliveredInstructionsContext
      ),
      hostHeldKey: held,
      canBackfillHandleRoot: isUnreplacedSingleRootChain(record.providerHandleChain),
      currentHeadMintedAtFence: extractActiveChainHeadMintedAtFence(record.providerHandleChain),
      currentLeaseFence: record.lease.runtimeFence
    })
    if (delivery.decision === 'skip') {
      return null
    }
    if (delivery.decision === 'backfill-handle-root') {
      persistDeliveredInstructions(db, sessionId, thread.id, targetKey, delivery.nextContext)
      return null
    }
    const text = buildInlineChatAnchorTurnPrompt(anchor, thread, resolution, resolvedState)
    const plannedFence = record.lease.runtimeFence
    const plannedContext = currentContext
    const threadId = thread.id
    return {
      text,
      instructionsKey: targetKey,
      given: (receipt) => {
        const activeDb = deps.getDatabase()
        const recordAtGiven = activeDb ? deps.getRecord(sessionId) : null
        if (!activeDb || !recordAtGiven) {
          return
        }
        const contextAtGiven = buildInlineChatDeliveredInstructionsContext(recordAtGiven)
        // Always re-verify owner lease and context: stale record.instructionsKey can yield instructionsRecorded=true after fence/handle changes.
        if (
          recordAtGiven.lease.claimStatus !== 'live' ||
          recordAtGiven.lease.runtimeFence !== plannedFence ||
          !isSameInlineChatNonHandleContext(plannedContext, contextAtGiven)
        ) {
          return
        }
        const sameHandleConfirmed =
          receipt.instructionsRecorded &&
          contextAtGiven.handleRootId === plannedContext.handleRootId
        // P1-beta: handle minted during turn 1 changes agentSessionInstructionsContext before receipt write.
        const forgedFirstChainSameTurn =
          plannedContext.handleRootId === null &&
          contextAtGiven.handleRootId !== null &&
          isUnreplacedSingleRootChain(recordAtGiven.providerHandleChain) &&
          extractActiveChainHeadMintedAtFence(recordAtGiven.providerHandleChain) === plannedFence
        if (!sameHandleConfirmed && !forgedFirstChainSameTurn) {
          return
        }
        persistDeliveredInstructions(activeDb, sessionId, threadId, targetKey, contextAtGiven)
      }
    }
  }

  return {
    plan: (sessionId, message, held, clientMessageId) =>
      planTurn(sessionId, message, held, clientMessageId),
    launchUpdate: (sessionId, message, held) => planTurn(sessionId, message, held),
    // Inline chat never renders instructions at launch; returning a key would pre-populate held === key and skip turn-1 delivery.
    launchedInstructions: () => null,
    mentions: () => Promise.resolve(null),
    handedOver: (sessionId, message) => deps.onHandedOver?.(sessionId, message),
    turnEnded: (sessionId, turnId, readItems, writeNote, ended) =>
      deps.onTurnEnded?.(sessionId, turnId, readItems, writeNote, ended),
    turnReplied: (sessionId, turnId) => deps.onTurnReplied?.(sessionId, turnId)
  }
}
