import { agentJournalSubmissionKey } from '../../shared/agent-session/journal/agent-session-journal-item-key'
import { isRootAgentJournalItem } from '../../shared/agent-session/journal/agent-session-journal-producer'
import type {
  AgentJournalRenderItem,
  AgentJournalSubmission
} from '../../shared/agent-session/journal/agent-session-journal-types'
import { isQueuedAgentJournalSubmission } from '../../shared/agent-session/requests/agent-session-queued-submission'
import { structuredAgentSessionReplacedStartFailureRowIds } from '../../shared/agent-session/view/structured-agent-session-message-projection'
import {
  sanitizeCrossWindowSelectionText,
  truncateUtf8Body
} from '../../shared/editor/selection-text-sanitization'
import {
  escapeInlineChatWrapperTags,
  formatReferencedPriorConversation,
  MAX_INLINE_CHAT_PRIOR_CONVERSATION_BYTES,
  type InlineChatReferencedTurn,
  type InlineChatSeedContext
} from '../../shared/inline-chat/inline-chat-turn-prompt'
import { measureUtf8ByteLength } from '../../shared/text/utf8-byte-limits'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import type { InlineChatThreadRecord } from './inline-chat-database-types'

const utf8Encoder = new TextEncoder()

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

export type ExtractedInlineChatBranchSeed = {
  seedContext: InlineChatSeedContext
  seedContextJson: string
  truncated: boolean
  byteLength: number
}

const normalizeByteCap = (maxBytes: number | undefined): number =>
  maxBytes !== undefined && Number.isFinite(maxBytes)
    ? Math.max(0, Math.floor(maxBytes))
    : MAX_INLINE_CHAT_PRIOR_CONVERSATION_BYTES

const truncationNoticeForCap = (cap: number): string =>
  cap === MAX_INLINE_CHAT_PRIOR_CONVERSATION_BYTES
    ? '\n[...prior conversation truncated at 48 KB]'
    : `\n[...prior conversation truncated at ${cap} bytes]`

const roleHeaderBytes = (role: InlineChatReferencedTurn['role']): number =>
  role === 'assistant' ? 11 : 6

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function truncateEscapedTurnText(escapedText: string, maxBytes: number): string {
  const { body, truncated } = truncateUtf8Body(escapedText, maxBytes)
  if (!truncated) {
    return body
  }
  const len = body.length
  const trim =
    body.endsWith('&') && escapedText.startsWith('lt;', len)
      ? 1
      : body.endsWith('&l') && escapedText.startsWith('t;', len)
        ? 2
        : body.endsWith('&lt') && escapedText.startsWith(';', len)
          ? 3
          : 0
  return trim > 0 ? body.slice(0, len - trim) : body
}

/** Parse a persisted `seed_context_json` blob into a validated `InlineChatSeedContext`, or null if absent/malformed. */
export function parseInlineChatSeedContext(rawJson: string | null): InlineChatSeedContext | null {
  if (!rawJson) {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(rawJson)
    if (
      !isPlainRecord(parsed) ||
      typeof parsed.sourceWorkspaceId !== 'string' ||
      typeof parsed.sourceWorktreeIdentityKey !== 'string' ||
      typeof parsed.sourceThreadId !== 'string' ||
      !(parsed.throughItemId === null || typeof parsed.throughItemId === 'string') ||
      !Array.isArray(parsed.turns)
    ) {
      return null
    }
    const turns: InlineChatReferencedTurn[] = []
    for (const entry of parsed.turns) {
      if (
        !isPlainRecord(entry) ||
        (entry.role !== 'user' && entry.role !== 'assistant') ||
        typeof entry.text !== 'string'
      ) {
        return null
      }
      turns.push({ role: entry.role, text: entry.text })
    }
    return {
      sourceWorkspaceId: parsed.sourceWorkspaceId,
      sourceWorktreeIdentityKey: parsed.sourceWorktreeIdentityKey,
      sourceThreadId: parsed.sourceThreadId,
      throughItemId: parsed.throughItemId,
      turns
    }
  } catch {
    return null
  }
}

const sanitizeAndEscapeTurns = (
  turns: readonly InlineChatReferencedTurn[]
): InlineChatReferencedTurn[] =>
  turns.flatMap((turn) => {
    const text = escapeInlineChatWrapperTags(sanitizeCrossWindowSelectionText(turn.text)).trim()
    return text.length > 0 ? [{ role: turn.role, text }] : []
  })

/** Fit escaped turns within `cap` bytes of `formatReferencedPriorConversation` output without double truncation. */
function fitReferencedTurnsWithinBudget(
  turns: readonly InlineChatReferencedTurn[],
  cap: number
): { turns: InlineChatReferencedTurn[]; truncated: boolean; byteLength: number } {
  if (turns.length === 0 || cap <= 0) {
    return { turns: [], truncated: turns.length > 0, byteLength: 0 }
  }
  const full = formatReferencedPriorConversation(turns, cap)
  if (!full.truncated) {
    return { turns: [...turns], truncated: false, byteLength: full.byteLength }
  }
  const notice = truncationNoticeForCap(cap)
  const noticeBytes = utf8Encoder.encode(notice).byteLength
  const contentCap = cap > noticeBytes ? cap - noticeBytes : cap
  const kept: InlineChatReferencedTurn[] = []
  let usedBytes = 0

  for (const turn of turns) {
    const separatorBytes = kept.length > 0 ? 2 : 0
    const headerBytes = roleHeaderBytes(turn.role)
    const textBytes = measureUtf8ByteLength(turn.text).byteLength
    const entryBytes = separatorBytes + headerBytes + textBytes
    if (usedBytes + entryBytes <= contentCap) {
      kept.push(turn)
      usedBytes += entryBytes
      continue
    }
    const availableForText = contentCap - usedBytes - separatorBytes - headerBytes
    if (availableForText > 0) {
      const clipped = truncateEscapedTurnText(turn.text, availableForText)
      kept.push({
        role: turn.role,
        text: cap > noticeBytes ? `${clipped}${notice}` : clipped
      })
    } else if (kept.length > 0 && cap > noticeBytes) {
      const last = kept.at(-1)!
      const lastBytes = measureUtf8ByteLength(last.text).byteLength
      const availableLast = Math.max(0, contentCap - (usedBytes - lastBytes))
      const clippedLast = truncateEscapedTurnText(last.text, availableLast)
      kept[kept.length - 1] = { role: last.role, text: `${clippedLast}${notice}` }
    }
    break
  }

  const verified = formatReferencedPriorConversation(kept, cap)
  return { turns: kept, truncated: true, byteLength: verified.byteLength }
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
    const submissionKey = agentJournalSubmissionKey(submission.clientMessageId)
    if (
      candidateIds.has(submissionKey) ||
      (submission.providerItemId !== null && candidateIds.has(submission.providerItemId))
    ) {
      candidateIds.add(submissionKey)
      if (submission.providerItemId) {
        candidateIds.add(submission.providerItemId)
      }
    }
  }
  return items.findIndex((item) => candidateIds.has(item.itemId))
}

/** Pure transcript extractor: truncates strictly at `throughItemId`, strips rejected/queued rows, escapes & caps to 48 KB. */
export function extractInlineChatBranchSeedFromItems(input: {
  sourceThread: Pick<
    InlineChatThreadRecord,
    'id' | 'originWorkspaceId' | 'originWorktreeIdentityKey' | 'seedContextJson'
  >
  items: readonly AgentJournalRenderItem[]
  submissions: readonly AgentJournalSubmission[]
  throughItemId?: string | null
  canonicalThroughItemId?: string | null
  maxBytes?: number
}): ExtractedInlineChatBranchSeed {
  const requestedThroughItemId = input.throughItemId ?? null
  let slicedItems = input.items
  if (requestedThroughItemId !== null) {
    const canonicalId = input.canonicalThroughItemId ?? requestedThroughItemId
    const cutIndex = findCutIndex(
      input.items,
      input.submissions,
      requestedThroughItemId,
      canonicalId
    )
    if (cutIndex === -1) {
      throw new InlineChatBranchSourceItemNotFoundError(
        input.sourceThread.id,
        requestedThroughItemId
      )
    }
    slicedItems = input.items.slice(0, cutIndex + 1)
  }

  const excludedSubmissions = buildExcludedSubmissionItemIds(input.submissions)
  const replacedFailures = structuredAgentSessionReplacedStartFailureRowIds(
    slicedItems,
    input.submissions
  )
  const inheritedTurns = parseInlineChatSeedContext(input.sourceThread.seedContextJson)?.turns ?? []
  const journalTurns: InlineChatReferencedTurn[] = []
  for (const item of slicedItems) {
    if (excludedSubmissions.has(item.itemId) || replacedFailures.has(item.itemId)) {
      continue
    }
    const turn = extractRenderItemTurn(item)
    if (turn) {
      journalTurns.push(turn)
    }
  }

  const cap = normalizeByteCap(input.maxBytes)
  const cleanedTurns = sanitizeAndEscapeTurns([...inheritedTurns, ...journalTurns])
  const fitted = fitReferencedTurnsWithinBudget(cleanedTurns, cap)
  const seedContext: InlineChatSeedContext = {
    sourceWorkspaceId: input.sourceThread.originWorkspaceId,
    sourceWorktreeIdentityKey: input.sourceThread.originWorktreeIdentityKey,
    sourceThreadId: input.sourceThread.id,
    throughItemId: requestedThroughItemId,
    turns: fitted.turns
  }
  return {
    seedContext,
    seedContextJson: JSON.stringify(seedContext),
    truncated: fitted.truncated,
    byteLength: fitted.byteLength
  }
}

/** Read a source inline-chat session's stored journal at rest and serialize its branch seed up to `throughItemId`. */
export async function readInlineChatBranchSeed(input: {
  host: Pick<StructuredAgentSessionHost, 'journalReads'>
  sourceThread: Pick<
    InlineChatThreadRecord,
    'id' | 'sessionId' | 'originWorkspaceId' | 'originWorktreeIdentityKey' | 'seedContextJson'
  >
  throughItemId?: string | null
  maxBytes?: number
}): Promise<ExtractedInlineChatBranchSeed> {
  const reads = await input.host.journalReads(input.sourceThread.sessionId)
  const requestedThroughItemId = input.throughItemId ?? null
  const [context, canonicalThroughItemId] = await Promise.all([
    reads.continuationContext(),
    requestedThroughItemId !== null
      ? reads.canonicalItemId(requestedThroughItemId)
      : Promise.resolve(null)
  ])
  return extractInlineChatBranchSeedFromItems({
    sourceThread: input.sourceThread,
    items: context.items,
    submissions: context.submissions,
    throughItemId: requestedThroughItemId,
    canonicalThroughItemId,
    maxBytes: input.maxBytes
  })
}
