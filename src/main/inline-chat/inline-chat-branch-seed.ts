import { isStructuredAgentSessionStartFailureRow } from '../../shared/agent-session/failures/structured-agent-session-start-failure-row-key'
import {
  agentJournalSubmissionKey,
  parseAgentJournalItemKey
} from '../../shared/agent-session/journal/agent-session-journal-item-key'
import { isRootAgentJournalItem } from '../../shared/agent-session/journal/agent-session-journal-producer'
import type {
  AgentJournalRenderItem,
  AgentJournalSubmission
} from '../../shared/agent-session/journal/agent-session-journal-types'
import { isQueuedAgentJournalSubmission } from '../../shared/agent-session/requests/agent-session-queued-submission'
import { structuredAgentSessionReplacedStartFailureRowIds } from '../../shared/agent-session/view/structured-agent-session-message-projection'
import {
  MAX_INLINE_CHAT_PRIOR_CONVERSATION_BYTES,
  type InlineChatReferencedTurn
} from '../../shared/inline-chat/inline-chat-turn-prompt'
import type { JournalSqlReads } from '../native-chat/agent-session-journal/journal-sql-reads'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import {
  buildInlineChatBranchSeedPayload,
  escapeSeedTurnText,
  hasPriorTruncationNotice,
  measureFormattedTurnBytes,
  normalizeSeedByteCap,
  parseInlineChatSeedContext,
  type BranchSeedSourceThread,
  type ExtractedInlineChatBranchSeed
} from './inline-chat-branch-seed-budget'
import { throwIfInlineChatAborted } from './inline-chat-git-error-classification'

export { hasPriorTruncationNotice, parseInlineChatSeedContext }
export type { ExtractedInlineChatBranchSeed }

export class InlineChatBranchSourceItemNotFoundError extends Error {
  readonly code = 'inline_chat_branch_item_not_found' as const

  constructor(
    readonly sourceThreadId: string,
    readonly throughItemId: string
  ) {
    super(
      `Item ${throughItemId} was not found in inline chat thread ${sourceThreadId}; cannot truncate branch seed.`
    )
    this.name = 'InlineChatBranchSourceItemNotFoundError'
  }
}

function buildExcludedSubmissionItemIds(
  submissions: readonly AgentJournalSubmission[]
): Set<string> {
  const excluded = new Set<string>()
  for (const submission of submissions) {
    if (submission.dispatchState === 'rejected' || isQueuedAgentJournalSubmission(submission)) {
      excluded.add(agentJournalSubmissionKey(submission.clientMessageId))
      if (submission.providerItemId) {
        excluded.add(submission.providerItemId)
      }
    }
  }
  return excluded
}

const isSubmissionUserMessageItem = (item: AgentJournalRenderItem): boolean =>
  item.body.kind === 'message' &&
  item.body.role === 'user' &&
  (item.itemId.startsWith('submission:') ||
    parseAgentJournalItemKey(item.itemId)?.provider === 'orca')

function extractRenderItemTurn(item: AgentJournalRenderItem): InlineChatReferencedTurn | null {
  if (
    !isRootAgentJournalItem(item) ||
    item.body.kind !== 'message' ||
    (item.body.role !== 'user' && item.body.role !== 'assistant') ||
    item.body.command
  ) {
    return null
  }
  const textParts = item.body.blocks.flatMap((block) => (block.type === 'text' ? [block.text] : []))
  return textParts.length > 0 ? { role: item.body.role, text: textParts.join('\n') } : null
}

function findCutIndex(
  items: readonly AgentJournalRenderItem[],
  submissions: readonly AgentJournalSubmission[],
  rawThroughItemId: string,
  canonicalThroughItemId: string
): number {
  const candidateIds = new Set<string>([rawThroughItemId, canonicalThroughItemId])
  for (const submission of submissions) {
    const key = agentJournalSubmissionKey(submission.clientMessageId)
    if (
      candidateIds.has(key) ||
      (submission.providerItemId !== null && candidateIds.has(submission.providerItemId))
    ) {
      candidateIds.add(key)
      if (submission.providerItemId) {
        candidateIds.add(submission.providerItemId)
      }
    }
  }
  return items.findIndex((item) => candidateIds.has(item.itemId))
}

const isAfterCutItem = (
  item: Pick<AgentJournalRenderItem, 'sequence' | 'sequenceIndex'>,
  cutItem: Pick<AgentJournalRenderItem, 'sequence' | 'sequenceIndex'>
): boolean =>
  item.sequence > cutItem.sequence ||
  (item.sequence === cutItem.sequence && (item.sequenceIndex ?? 0) > (cutItem.sequenceIndex ?? 0))

function finalizeBranchSeed(params: {
  sourceThread: BranchSeedSourceThread
  items: readonly AgentJournalRenderItem[]
  submissions: readonly AgentJournalSubmission[]
  requestedThroughItemId: string | null
  maxBytes?: number
  sourceTruncatedByScan?: boolean
}): ExtractedInlineChatBranchSeed {
  const excluded = buildExcludedSubmissionItemIds(params.submissions)
  const replaced = structuredAgentSessionReplacedStartFailureRowIds(
    params.items,
    params.submissions
  )
  const journalTurns = params.items.flatMap((item) => {
    if (excluded.has(item.itemId) || replaced.has(item.itemId)) {
      return []
    }
    const turn = extractRenderItemTurn(item)
    return turn ? [turn] : []
  })
  return buildInlineChatBranchSeedPayload({
    sourceThread: params.sourceThread,
    journalTurns,
    requestedThroughItemId: params.requestedThroughItemId,
    maxBytes: params.maxBytes,
    sourceTruncatedByScan: params.sourceTruncatedByScan
  })
}

/** Pure transcript extractor: truncates strictly at `throughItemId`, strips rejected/queued rows, escapes & caps to 48 KB. */
export function extractInlineChatBranchSeedFromItems(input: {
  sourceThread: BranchSeedSourceThread
  items: readonly AgentJournalRenderItem[]
  submissions: readonly AgentJournalSubmission[]
  throughItemId?: string | null
  canonicalThroughItemId?: string | null
  maxBytes?: number
}): ExtractedInlineChatBranchSeed {
  const requestedThroughItemId = input.throughItemId ?? null
  let slicedItems = input.items
  if (requestedThroughItemId !== null) {
    const cutIndex = findCutIndex(
      input.items,
      input.submissions,
      requestedThroughItemId,
      input.canonicalThroughItemId ?? requestedThroughItemId
    )
    if (cutIndex === -1) {
      throw new InlineChatBranchSourceItemNotFoundError(
        input.sourceThread.id,
        requestedThroughItemId
      )
    }
    slicedItems = input.items.slice(0, cutIndex + 1)
  }
  return finalizeBranchSeed({
    sourceThread: input.sourceThread,
    items: slicedItems,
    submissions: input.submissions,
    requestedThroughItemId,
    maxBytes: input.maxBytes
  })
}

async function resolveCutItemInJournal(
  reads: JournalSqlReads,
  sourceThreadId: string,
  throughItemId: string,
  canonicalId: string,
  floorSequence: number | null
): Promise<AgentJournalRenderItem> {
  let cutItem = await reads.item(canonicalId)
  if (!cutItem) {
    const parsedKey = parseAgentJournalItemKey(throughItemId)
    if (parsedKey?.provider === 'orca') {
      const submission = await reads.submission(parsedKey.clientMessageId)
      if (submission?.providerItemId) {
        cutItem = await reads.item(await reads.canonicalItemId(submission.providerItemId))
      }
    }
  }
  if (!cutItem || (floorSequence !== null && cutItem.sequence <= floorSequence)) {
    throw new InlineChatBranchSourceItemNotFoundError(sourceThreadId, throughItemId)
  }
  return cutItem
}

async function loadVisitedSubmissions(
  reads: JournalSqlReads,
  itemIds: readonly string[]
): Promise<AgentJournalSubmission[]> {
  if (itemIds.length === 0) {
    return []
  }
  const batch = await reads.input({
    kind: 'batch',
    reads: itemIds.map((itemId) => ({ kind: 'input-for-item' as const, itemId }))
  })
  return batch.results.flatMap((entry) =>
    entry.kind === 'input-for-item' && entry.submission ? [entry.submission] : []
  )
}

/** Read a source inline-chat session's stored journal with bounded indexed scanning and serialize its branch seed up to `throughItemId`. */
export async function readInlineChatBranchSeed(input: {
  host: Pick<StructuredAgentSessionHost, 'journalReads'>
  sourceThread: BranchSeedSourceThread & { sessionId: string }
  throughItemId?: string | null
  maxBytes?: number
  signal?: AbortSignal
}): Promise<ExtractedInlineChatBranchSeed> {
  throwIfInlineChatAborted(input.signal)
  const cap = normalizeSeedByteCap(input.maxBytes)
  const requestedThroughItemId = input.throughItemId ?? null
  const reads = await input.host.journalReads(input.sourceThread.sessionId)
  throwIfInlineChatAborted(input.signal)
  const [floor, canonicalThroughId] = await Promise.all([
    reads.contextFloor(),
    requestedThroughItemId !== null
      ? reads.canonicalItemId(requestedThroughItemId)
      : Promise.resolve(null)
  ])
  throwIfInlineChatAborted(input.signal)
  const floorSequence = floor?.sequence ?? null
  const cutItem =
    requestedThroughItemId !== null && canonicalThroughId !== null
      ? await resolveCutItemInJournal(
          reads,
          input.sourceThread.id,
          requestedThroughItemId,
          canonicalThroughId,
          floorSequence
        )
      : null
  throwIfInlineChatAborted(input.signal)

  const visitedItems: AgentJournalRenderItem[] = []
  const submissionItemIds: string[] = []
  const controller = new AbortController()
  const onCallerAbort = (): void => controller.abort()
  input.signal?.addEventListener('abort', onCallerAbort, { once: true })
  const candidateByteCeiling = Math.max(cap * 2, MAX_INLINE_CHAT_PRIOR_CONVERSATION_BYTES * 2)
  let confirmedBytes = 0
  let confirmedCount = 0
  let candidateBytes = 0
  let candidateCount = 0
  let scanTruncatedByBudget = false

  try {
    await reads.visitItems(
      { kinds: ['message'], outputs: 'preview', signal: controller.signal },
      (_itemId, _sequence, _body, _attribution, item) => {
        if (
          controller.signal.aborted ||
          (floorSequence !== null && item.sequence <= floorSequence)
        ) {
          return
        }
        if (cutItem !== null && item.itemId !== cutItem.itemId && isAfterCutItem(item, cutItem)) {
          controller.abort()
          return
        }
        visitedItems.push(item)
        const isSubmissionUser = isSubmissionUserMessageItem(item)
        if (isSubmissionUser) {
          submissionItemIds.push(item.itemId)
        }
        const turn = extractRenderItemTurn(item)
        const escaped = turn ? escapeSeedTurnText(turn.text) : ''
        if (turn && escaped.length > 0) {
          candidateBytes += measureFormattedTurnBytes(turn.role, escaped, candidateCount > 0)
          candidateCount += 1
          if (!isSubmissionUser && !isStructuredAgentSessionStartFailureRow(item.itemId)) {
            confirmedBytes += measureFormattedTurnBytes(turn.role, escaped, confirmedCount > 0)
            confirmedCount += 1
          }
        }
        if (cutItem !== null && item.itemId === cutItem.itemId) {
          controller.abort()
          return
        }
        if (confirmedBytes > cap || candidateBytes > candidateByteCeiling) {
          scanTruncatedByBudget = true
          controller.abort()
        }
      }
    )
  } catch (error) {
    if (!controller.signal.aborted) {
      throw error
    }
  } finally {
    input.signal?.removeEventListener('abort', onCallerAbort)
  }
  throwIfInlineChatAborted(input.signal)

  const visitedSubmissions = await loadVisitedSubmissions(reads, submissionItemIds)
  throwIfInlineChatAborted(input.signal)
  return finalizeBranchSeed({
    sourceThread: input.sourceThread,
    items: visitedItems,
    submissions: visitedSubmissions,
    requestedThroughItemId,
    maxBytes: input.maxBytes,
    sourceTruncatedByScan: scanTruncatedByBudget
  })
}
