import type { AgentJournalMessageItem } from '../../shared/agent-session/journal/agent-session-journal-types'
import type { AgentSessionRecord } from '../../shared/agent-session/lifecycle/agent-session-record'
import { buildInlineChatTurnPrompt } from '../../shared/inline-chat/inline-chat-turn-prompt'
import type {
  InlineChatViewTarget,
  ResolvedInlineAnchorStatus
} from '../../shared/inline-chat/inline-chat-types'
import type { StructuredAgentSessionLogger } from '../native-chat/agent-session-wire/host/structured-agent-session-logger'
import type {
  StructuredAgentSessionTurnContext,
  StructuredAgentSessionTurnContextPlan
} from '../native-chat/agent-session-wire/structured-agent-session-turn-context'
import type { InlineChatDatabase } from './inline-chat-database'
import type { InlineChatAnchorRecord, InlineChatThreadRecord } from './inline-chat-database-types'
import {
  buildInlineChatDeliveredInstructionsContext,
  computeInlineChatAnchorInstructionsKey,
  defaultInlineChatAnchorResolution,
  evaluateInlineChatInstructionsDelivery,
  isSameInlineChatNonHandleContext,
  isUnreplacedSingleRootChain,
  parseInlineChatDeliveredInstructionsContext,
  parseInlineChatSeedContext,
  serializeInlineChatDeliveredInstructionsContext,
  type InlineChatDeliveredInstructionsContext
} from './inline-chat-turn-context-state'

export {
  buildInlineChatDeliveredInstructionsContext,
  computeInlineChatAnchorInstructionsKey,
  computeInlineChatInstructionsKey,
  computeInlineChatSeedContextHash,
  DEFAULT_INLINE_CHAT_INITIAL_TITLE_MAX_CHARS,
  defaultInlineChatAnchorResolution,
  deriveInlineChatInitialTitle,
  evaluateInlineChatInstructionsDelivery,
  extractActiveChainHeadHandleRootId,
  formatInlineChatRewindFingerprint,
  isSameInlineChatNonHandleContext,
  isUnreplacedSingleRootChain,
  parseInlineChatDeliveredInstructionsContext,
  parseInlineChatSeedContext,
  serializeInlineChatDeliveredInstructionsContext
} from './inline-chat-turn-context-state'
export type {
  InlineChatDeliveredInstructionsContext,
  InlineChatInstructionsDeliveryDecision,
  InlineChatInstructionsDeliveryInput,
  InlineChatInstructionsKeyInput,
  InlineChatInstructionsSendReason
} from './inline-chat-turn-context-state'

export type InlineChatTurnContextAnchorState = {
  resolution: ResolvedInlineAnchorStatus
  languageId?: string | null
  currentHeadSha?: string | null
  viewTarget?: InlineChatViewTarget | null
  isDiffOriginalSide?: boolean
  isFromHistoricalCommit?: boolean
}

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

export type RouteStructuredAgentSessionTurnContextDeps = {
  getRecord: (sessionId: string) => AgentSessionRecord | null | undefined
  inlineChat:
    | StructuredAgentSessionTurnContext
    | (() => StructuredAgentSessionTurnContext | null | undefined)
  fallback?: StructuredAgentSessionTurnContext
  logger?: Pick<StructuredAgentSessionLogger, 'warn'>
}

export function createInlineChatTurnContext(
  deps: InlineChatTurnContextDeps
): StructuredAgentSessionTurnContext {
  const now = deps.now ?? Date.now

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
    _message: AgentJournalMessageItem,
    held?: string | null
  ): Promise<StructuredAgentSessionTurnContextPlan | null> => {
    const initialRecord = deps.getRecord(sessionId)
    if (!initialRecord || initialRecord.purpose !== 'inline-chat') {
      return null
    }
    const db = deps.getDatabase()
    if (!db || !db.isOpen()) {
      return null
    }
    let thread = db.getThreadBySessionId(sessionId)
    let anchor = thread ? db.getAnchorById(thread.anchorId) : null
    if (!thread || !anchor) {
      return null
    }
    let resolvedState: InlineChatTurnContextAnchorState | null | undefined
    if (deps.resolveAnchorState) {
      try {
        resolvedState = await deps.resolveAnchorState({
          sessionId,
          record: initialRecord,
          thread,
          anchor
        })
      } catch (error) {
        deps.logger?.warn('resolving inline-chat anchor state for turn context failed', {
          scope: 'inline-chat-turn-context',
          sessionId,
          error
        })
      }
      if (!db.isOpen()) {
        return null
      }
      thread = db.getThreadBySessionId(sessionId)
      anchor = thread ? db.getAnchorById(thread.anchorId) : null
      if (!thread || !anchor) {
        return null
      }
    }
    const record = deps.resolveAnchorState ? deps.getRecord(sessionId) : initialRecord
    if (!record || record.purpose !== 'inline-chat') {
      return null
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
      canBackfillHandleRoot: isUnreplacedSingleRootChain(record.providerHandleChain)
    })
    if (delivery.decision === 'skip') {
      return null
    }
    if (delivery.decision === 'backfill-handle-root') {
      persistDeliveredInstructions(db, sessionId, thread.id, targetKey, delivery.nextContext)
      return null
    }
    const text = buildInlineChatTurnPrompt({
      anchorFilePath: anchor.anchorFilePath,
      anchorKind: anchor.anchorKind,
      uncommittedSource: anchor.uncommittedSource,
      originalRange: {
        startLine: anchor.startLine,
        startCol: anchor.startCol,
        endLine: anchor.endLine,
        endCol: anchor.endCol
      },
      resolution,
      selectedRawText: anchor.selectedRawText,
      languageId: resolvedState?.languageId ?? null,
      originCommitSha: anchor.originCommitSha,
      originCommitSubject: anchor.originCommitSubject,
      baseCommitSha: anchor.baseCommitSha,
      currentHeadSha: resolvedState?.currentHeadSha ?? null,
      viewTarget: resolvedState?.viewTarget ?? null,
      isDiffOriginalSide: resolvedState?.isDiffOriginalSide,
      isFromHistoricalCommit: resolvedState?.isFromHistoricalCommit,
      seedContext: parseInlineChatSeedContext(thread.seedContextJson)
    })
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
          isUnreplacedSingleRootChain(recordAtGiven.providerHandleChain)
        if (!sameHandleConfirmed && !forgedFirstChainSameTurn) {
          return
        }
        persistDeliveredInstructions(activeDb, sessionId, threadId, targetKey, contextAtGiven)
      }
    }
  }

  return {
    plan: (sessionId, message, held) => planTurn(sessionId, message, held),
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

export function routeStructuredAgentSessionTurnContext(
  deps: RouteStructuredAgentSessionTurnContextDeps
): StructuredAgentSessionTurnContext {
  const isInlineChat = (sessionId: string): boolean =>
    deps.getRecord(sessionId)?.purpose === 'inline-chat'

  const resolveInlineChat = (sessionId: string): StructuredAgentSessionTurnContext | null => {
    if (typeof deps.inlineChat !== 'function') {
      return deps.inlineChat
    }
    try {
      return deps.inlineChat() ?? null
    } catch (error) {
      deps.logger?.warn('resolving inline-chat turn context failed', {
        scope: 'inline-chat-turn-context',
        sessionId,
        error
      })
      return null
    }
  }

  const target = (sessionId: string): StructuredAgentSessionTurnContext | null =>
    isInlineChat(sessionId) ? resolveInlineChat(sessionId) : (deps.fallback ?? null)

  return {
    plan: async (sessionId, message, held, clientMessageId) =>
      (await target(sessionId)?.plan(sessionId, message, held, clientMessageId)) ?? null,
    launchUpdate: async (sessionId, message, held) =>
      (await target(sessionId)?.launchUpdate?.(sessionId, message, held)) ?? null,
    launchedInstructions: (sessionId) =>
      isInlineChat(sessionId) ? null : (deps.fallback?.launchedInstructions?.(sessionId) ?? null),
    mentions: async (sessionId, message) =>
      (await target(sessionId)?.mentions?.(sessionId, message)) ?? null,
    handedOver: (sessionId, message) => {
      target(sessionId)?.handedOver?.(sessionId, message)
    },
    turnEnded: (sessionId, turnId, readItems, writeNote, ended) => {
      target(sessionId)?.turnEnded?.(sessionId, turnId, readItems, writeNote, ended)
    },
    turnReplied: (sessionId, turnId) => {
      target(sessionId)?.turnReplied?.(sessionId, turnId)
    }
  }
}
