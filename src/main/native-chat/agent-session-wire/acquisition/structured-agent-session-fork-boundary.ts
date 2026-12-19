import {
  agentJournalItemKey,
  parseAgentJournalItemKey
} from '../../../../shared/agent-session/journal/agent-session-journal-item-key'
import { activeProviderContext } from '../../../../shared/agent-session/conversation-context/agent-session-provider-context'
import { agentSessionProviderHandleRoot } from '../../../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle-encoding'
import { agentSessionCurrentContextRows } from '../../../../shared/agent-session/conversation-context/agent-session-context-clear'
import { savedRewindKeys } from '../../../../shared/agent-session/lifecycle/rewind/agent-session-rewind'
import { readAgentJournalTurn } from '../../../../shared/agent-session/lifecycle/records/agent-session-turn-record'
import { isRootAgentJournalItem } from '../../../../shared/agent-session/journal/agent-session-journal-producer'
import type {
  AgentJournalRenderItem,
  AgentJournalSnapshot,
  AgentJournalTurnLifecycle
} from '../../../../shared/agent-session/journal/agent-session-journal-types'
import type { AgentSessionRecord } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import { normalizeAntigravityFingerprintText } from '../../../antigravity/antigravity-checkpoint-fork-contract'
import type { JournalAntigravityForkContext } from '../../agent-session-journal/journal-domain-antigravity-fork-context'
import type { StructuredAgentSessionAdapter } from '../providers/structured-agent-session-adapter'

type Checkpoint = NonNullable<
  Parameters<NonNullable<StructuredAgentSessionAdapter['copyConversation']>>[0]['checkpoint']
>

function isRootOpeningUserMessage(item: AgentJournalRenderItem): boolean {
  return (
    isRootAgentJournalItem(item) &&
    item.body.kind === 'message' &&
    item.body.role === 'user' &&
    item.turnScope?.kind !== 'turn' &&
    !item.body.blocks.some((block) => block.type === 'tool-result')
  )
}

function isSelfKeyedUnpromptedRootTurn(item: AgentJournalRenderItem): boolean {
  if (!isRootAgentJournalItem(item)) {
    return false
  }
  const turn = readAgentJournalTurn(item.body)
  return turn !== null && turn.userItemId === item.itemId
}

function extractMessageText(item: AgentJournalRenderItem): string {
  if (item.body.kind !== 'message') {
    return ''
  }
  return item.body.blocks.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n')
}

function findTurnEndAssistant(
  items: readonly AgentJournalRenderItem[],
  startIndex: number,
  endIndex: number,
  fallback: AgentJournalRenderItem
): AgentJournalRenderItem {
  for (let i = endIndex - 1; i >= startIndex; i -= 1) {
    const item = items[i]!
    if (
      isRootAgentJournalItem(item) &&
      item.body.kind === 'message' &&
      item.body.role === 'assistant'
    ) {
      return item
    }
  }
  return fallback
}

function extractAntigravityTurnFingerprint(
  items: readonly AgentJournalRenderItem[],
  selectedIndex: number,
  turnEndAssistant: AgentJournalRenderItem,
  root: AgentJournalRenderItem | undefined,
  turn: AgentJournalTurnLifecycle | null,
  omittedKeys: ReadonlySet<string>
): Checkpoint['antigravityTurnFingerprint'] {
  const assistantPrefix = normalizeAntigravityFingerprintText(extractMessageText(turnEndAssistant))
  if (!assistantPrefix) {
    return undefined
  }
  const openerItemId = turn?.userItemId
  const isUnpromptedTurn = Boolean(root && openerItemId === root.itemId)

  let rootUserTurnOrdinal = 0
  let subTurnOrdinal = 0
  let lastUser: AgentJournalRenderItem | null = null
  for (let i = 0; i <= selectedIndex; i += 1) {
    const item = items[i]!
    if (isRootOpeningUserMessage(item) && !omittedKeys.has(item.itemId)) {
      rootUserTurnOrdinal += 1
      subTurnOrdinal = 0
      lastUser = item
      if (!isUnpromptedTurn && openerItemId !== undefined && item.itemId === openerItemId) {
        break
      }
      continue
    }
    if (isSelfKeyedUnpromptedRootTurn(item)) {
      subTurnOrdinal += 1
      if (isUnpromptedTurn && item.itemId === root!.itemId) {
        break
      }
    }
  }

  if (isUnpromptedTurn) {
    if (subTurnOrdinal < 1) {
      return undefined
    }
    const userPrefix = lastUser
      ? normalizeAntigravityFingerprintText(extractMessageText(lastUser))
      : ''
    if (rootUserTurnOrdinal >= 1 && !userPrefix) {
      return undefined
    }
    return { rootUserTurnOrdinal, subTurnOrdinal, userPrefix, assistantPrefix }
  }

  if (!lastUser || rootUserTurnOrdinal < 1) {
    return undefined
  }
  if (openerItemId !== undefined && lastUser.itemId !== openerItemId) {
    return undefined
  }
  const userPrefix = normalizeAntigravityFingerprintText(extractMessageText(lastUser))
  if (!userPrefix) {
    return undefined
  }
  return { rootUserTurnOrdinal, subTurnOrdinal: 0, userPrefix, assistantPrefix }
}

function fingerprintFromAntigravityContext(
  ctx: JournalAntigravityForkContext
): Checkpoint['antigravityTurnFingerprint'] {
  if (!ctx.fingerprintValid) {
    return undefined
  }
  const assistantPrefix = normalizeAntigravityFingerprintText(ctx.turnEndText)
  if (!assistantPrefix) {
    return undefined
  }
  const userPrefix = normalizeAntigravityFingerprintText(ctx.openerUserText)
  if (ctx.rootUserTurnOrdinal >= 1 && !userPrefix) {
    return undefined
  }
  return {
    rootUserTurnOrdinal: ctx.rootUserTurnOrdinal,
    subTurnOrdinal: ctx.subTurnOrdinal,
    userPrefix,
    assistantPrefix
  }
}

/** Fork admission follows the retained containing root, independently of rewind eligibility. */
export function structuredAgentSessionForkBoundary(
  snapshot: AgentJournalSnapshot,
  record: AgentSessionRecord,
  throughItemId: string,
  capability: 'checkpoint' | 'tip' | 'portable' = 'checkpoint',
  antigravityContext?: JournalAntigravityForkContext | null
): { checkpoint: Checkpoint; latest: boolean; nextItemId: string | null; retained: string } | null {
  const { items } = agentSessionCurrentContextRows(snapshot.items, snapshot.submissions)
  const index = items.findIndex((item) => item.itemId === throughItemId)
  const selected = items[index]
  if (
    !selected ||
    !isRootAgentJournalItem(selected) ||
    selected.body.kind !== 'message' ||
    selected.body.role !== 'assistant'
  ) {
    return null
  }
  const turnId = selected.turnScope?.kind === 'turn' ? selected.turnScope.turnItemId : undefined
  const root = turnId ? items.find((item) => item.itemId === turnId) : undefined
  const turn = root ? readAgentJournalTurn(root.body) : null
  const keys = savedRewindKeys(snapshot.submissions)
  const next = items.slice(index + 1).find((item) => {
    const nextTurn = readAgentJournalTurn(item.body)
    return (
      isRootAgentJournalItem(item) &&
      (nextTurn
        ? item.itemId !== turnId
        : item.body.kind === 'message' &&
          item.body.role === 'user' &&
          item.turnScope?.kind !== 'turn' &&
          !item.body.blocks.some((block) => block.type === 'tool-result'))
    )
  })
  const nextIndex = next ? items.indexOf(next) : items.length
  const turnEndAssistant = findTurnEndAssistant(items, index, nextIndex, selected)
  const nextTurn = next && readAgentJournalTurn(next.body)
  const nextIdentity = next && keys.nativeIdentity(nextTurn?.userItemId ?? next.itemId)
  const identity = keys.nativeIdentity(selected.itemId)
  const opener = turn?.userItemId ? keys.nativeIdentity(turn.userItemId) : undefined
  // A portable fork never reads the agent's conversation, so its session may move on.
  const head = capability === 'portable' ? undefined : record.providerHandleChain.at(-1)
  const settled = Boolean(
    next ||
    (turn && (turn.state === 'completed' || turn.state === 'interrupted')) ||
    record.lease.deathEvidence
  )
  const antigravityStepIndex =
    record.provider === 'antigravity' ? turn?.providerTurnCheckpoint?.stepIndex : undefined
  const resolvedTurnEndId = antigravityContext?.turnEndItemId ?? turnEndAssistant.itemId
  const antigravityTurnEndItemId =
    record.provider === 'antigravity' && resolvedTurnEndId !== selected.itemId
      ? keys.providerKey(resolvedTurnEndId)
      : undefined
  const antigravityTurnFingerprint =
    record.provider === 'antigravity'
      ? antigravityContext
        ? fingerprintFromAntigravityContext(antigravityContext)
        : extractAntigravityTurnFingerprint(
            items,
            index,
            turnEndAssistant,
            root,
            turn,
            keys.omitted
          )
      : undefined
  const checkpoint: Checkpoint = {
    selectedItemId: keys.providerKey(selected.itemId),
    settled,
    latest: !next,
    ...(turn ? { turnId: turn.providerTurnId ?? turn.turnId } : {}),
    ...(identity?.provider === 'codex' ? { turnId: identity.turnId } : {}),
    ...(opener?.provider === 'claude'
      ? { rootMessage: { sessionId: opener.sessionId, uuid: opener.uuid } }
      : {}),
    ...(identity?.provider === 'claude'
      ? { throughMessage: { sessionId: identity.sessionId, uuid: identity.uuid } }
      : {}),
    ...(nextIdentity?.provider === 'claude'
      ? { beforeMessage: { sessionId: nextIdentity.sessionId, uuid: nextIdentity.uuid } }
      : {}),
    ...(antigravityStepIndex !== undefined ? { antigravityStepIndex } : {}),
    ...(antigravityTurnEndItemId ? { antigravityTurnEndItemId } : {}),
    ...(antigravityTurnFingerprint ? { antigravityTurnFingerprint } : {})
  }
  return {
    checkpoint,
    latest: !next,
    nextItemId: next?.itemId ?? null,
    retained: JSON.stringify({
      selected: selected.itemId,
      root: root?.itemId,
      identity,
      opener,
      floor: record.providerContextBoundary,
      rewind: record.rewind,
      head: capability === 'tip' ? head : head && agentSessionProviderHandleRoot(head.handle)
    })
  }
}

export function hasUnconfirmedForkContextTransition(
  record: AgentSessionRecord,
  pendingClear: boolean
): boolean {
  return (
    pendingClear ||
    record.rewind?.phase === 'prepared' ||
    record.rewind?.phase === 'provider-succeeded' ||
    (record.conversationCommand?.command === 'clear' &&
      (record.conversationCommand.phase === 'prepared' ||
        record.conversationCommand.state === 'unknown'))
  )
}

export function resolveInheritedAncestorThroughItemId(
  throughItemId: string,
  childHeadNativeId: string | undefined,
  ancestor: AgentSessionRecord | null | undefined
): string {
  const originalHead = ancestor && activeProviderContext(ancestor).head
  const key = parseAgentJournalItemKey(throughItemId)
  return key?.provider === 'codex' && key.threadId === childHeadNativeId && originalHead
    ? agentJournalItemKey({
        provider: 'codex',
        threadId: originalHead.handle.nativeId,
        turnId: key.turnId,
        ordinal: key.ordinal
      })
    : throughItemId
}
