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
import type { InlineChatThreadRecord } from './inline-chat-database-types'

export type BranchSeedSourceThread = Pick<
  InlineChatThreadRecord,
  'id' | 'originWorkspaceId' | 'originWorktreeIdentityKey' | 'seedContextJson'
>

export type ExtractedInlineChatBranchSeed = {
  seedContext: InlineChatSeedContext
  seedContextJson: string
  truncated: boolean
  byteLength: number
}

const utf8Encoder = new TextEncoder()
const PRIOR_TRUNCATION_NOTICE_RE =
  /(?:\r?\n)?\[\.\.\.prior conversation truncated at (?:48 KB|\d+ bytes)\]$/

export const normalizeSeedByteCap = (maxBytes: number | undefined): number =>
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

export function stripPriorTruncationNotice(text: string): string {
  let cleaned = text.trimEnd()
  while (PRIOR_TRUNCATION_NOTICE_RE.test(cleaned)) {
    cleaned = cleaned.replace(PRIOR_TRUNCATION_NOTICE_RE, '').trimEnd()
  }
  return cleaned
}

export function hasPriorTruncationNotice(turns: readonly InlineChatReferencedTurn[]): boolean {
  const last = turns.at(-1)
  return last !== undefined && PRIOR_TRUNCATION_NOTICE_RE.test(last.text.trimEnd())
}

export function escapeSeedTurnText(text: string): string {
  const withoutNotice = stripPriorTruncationNotice(text)
  return escapeInlineChatWrapperTags(sanitizeCrossWindowSelectionText(withoutNotice)).trim()
}

export function measureFormattedTurnBytes(
  role: InlineChatReferencedTurn['role'],
  escapedText: string,
  hasPrecedingTurn: boolean
): number {
  return (
    (hasPrecedingTurn ? 2 : 0) +
    roleHeaderBytes(role) +
    measureUtf8ByteLength(escapedText).byteLength
  )
}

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

const sanitizeStripAndEscapeTurns = (
  turns: readonly InlineChatReferencedTurn[]
): InlineChatReferencedTurn[] =>
  turns.flatMap((turn) => {
    const text = escapeSeedTurnText(turn.text)
    return text.length > 0 ? [{ role: turn.role, text }] : []
  })

function appendTrailingNoticeToLastTurn(
  turns: readonly InlineChatReferencedTurn[],
  notice: string
): InlineChatReferencedTurn[] {
  const last = turns.at(-1)
  if (!last) {
    return []
  }
  return [...turns.slice(0, -1), { role: last.role, text: `${last.text}${notice}` }]
}

/** Fit prefix of escaped turns within `cap` bytes with a single trailing notice and zero double truncation. */
function fitPrefixTurnsWithinBudget(
  turns: readonly InlineChatReferencedTurn[],
  cap: number
): { turns: InlineChatReferencedTurn[]; truncated: boolean; byteLength: number } {
  const notice = truncationNoticeForCap(cap)
  const noticeBytes = utf8Encoder.encode(notice).byteLength
  const canAppendNotice = cap > noticeBytes
  const contentCap = canAppendNotice ? cap - noticeBytes : cap
  const kept: InlineChatReferencedTurn[] = []
  let usedBytes = 0
  let appendedNotice = false

  for (const turn of turns) {
    const entryBytes = measureFormattedTurnBytes(turn.role, turn.text, kept.length > 0)
    if (usedBytes + entryBytes <= contentCap) {
      kept.push(turn)
      usedBytes += entryBytes
      continue
    }
    const separatorBytes = kept.length > 0 ? 2 : 0
    const availableForText = contentCap - usedBytes - separatorBytes - roleHeaderBytes(turn.role)
    if (availableForText > 0) {
      const clipped = truncateEscapedTurnText(turn.text, availableForText)
      kept.push({ role: turn.role, text: canAppendNotice ? `${clipped}${notice}` : clipped })
      appendedNotice = canAppendNotice
    } else if (kept.length > 0 && canAppendNotice) {
      const last = kept.at(-1)!
      const lastBytes = measureUtf8ByteLength(last.text).byteLength
      const availableLast = Math.max(0, contentCap - (usedBytes - lastBytes))
      const clippedLast = truncateEscapedTurnText(last.text, availableLast)
      kept[kept.length - 1] = { role: last.role, text: `${clippedLast}${notice}` }
      appendedNotice = true
    }
    break
  }

  const finalTurns =
    !appendedNotice && canAppendNotice && kept.length > 0
      ? appendTrailingNoticeToLastTurn(kept, notice)
      : kept
  const verified = formatReferencedPriorConversation(finalTurns, cap)
  return { turns: finalTurns, truncated: true, byteLength: verified.byteLength }
}

/**
 * Strip prior truncation notices and fit `[inherited, journal]` within `cap` UTF-8 bytes.
 * On multi-hop branches (A -> B -> C), preserve Thread B's own `journal` turns first so an already-capped
 * `inherited` transcript from A never starves B's own conversation.
 */
export function fitMultiHopTurnsWithinBudget(
  rawInherited: readonly InlineChatReferencedTurn[],
  rawJournal: readonly InlineChatReferencedTurn[],
  cap: number,
  options?: { sourceTruncatedByScan?: boolean }
): { turns: InlineChatReferencedTurn[]; truncated: boolean; byteLength: number } {
  const inherited = sanitizeStripAndEscapeTurns(rawInherited)
  const journal = sanitizeStripAndEscapeTurns(rawJournal)
  const sourceTruncated = options?.sourceTruncatedByScan === true
  if (cap <= 0 || (inherited.length === 0 && journal.length === 0)) {
    return {
      turns: [],
      truncated: sourceTruncated || inherited.length > 0 || journal.length > 0,
      byteLength: 0
    }
  }
  const combined = [...inherited, ...journal]
  if (!sourceTruncated) {
    const full = formatReferencedPriorConversation(combined, cap)
    if (!full.truncated) {
      return { turns: combined, truncated: false, byteLength: full.byteLength }
    }
  }
  if (journal.length === 0) {
    return fitPrefixTurnsWithinBudget(inherited, cap)
  }
  if (inherited.length === 0) {
    return fitPrefixTurnsWithinBudget(journal, cap)
  }

  const notice = truncationNoticeForCap(cap)
  const noticeBytes = utf8Encoder.encode(notice).byteLength
  const canAppendNotice = cap > noticeBytes
  const contentCap = canAppendNotice ? cap - noticeBytes : cap
  const journalCheck = formatReferencedPriorConversation(journal, contentCap)
  if (journalCheck.truncated) {
    return fitPrefixTurnsWithinBudget(journal, cap)
  }

  // Reserve 2 bytes for the `\n\n` separator between the kept suffix of `inherited` and `journal`.
  const availableForInherited = contentCap - journalCheck.byteLength - 2
  const keptInheritedReversed: InlineChatReferencedTurn[] = []
  let inheritedUsed = 0
  if (availableForInherited > 0) {
    for (let index = inherited.length - 1; index >= 0; index -= 1) {
      const turn = inherited[index]
      const entryBytes = measureFormattedTurnBytes(
        turn.role,
        turn.text,
        keptInheritedReversed.length > 0
      )
      if (inheritedUsed + entryBytes <= availableForInherited) {
        keptInheritedReversed.push(turn)
        inheritedUsed += entryBytes
        continue
      }
      if (keptInheritedReversed.length === 0) {
        const availableForText = availableForInherited - roleHeaderBytes(turn.role)
        if (availableForText > 0) {
          const clipped = truncateEscapedTurnText(turn.text, availableForText)
          if (clipped.length > 0) {
            keptInheritedReversed.push({ role: turn.role, text: clipped })
          }
        }
      }
      break
    }
  }
  const merged = [...keptInheritedReversed.toReversed(), ...journal]
  const finalTurns = canAppendNotice ? appendTrailingNoticeToLastTurn(merged, notice) : merged
  const verified = formatReferencedPriorConversation(finalTurns, cap)
  return { turns: finalTurns, truncated: true, byteLength: verified.byteLength }
}

/** Serialize fitted multi-hop turns into an `ExtractedInlineChatBranchSeed`. */
export function buildInlineChatBranchSeedPayload(params: {
  sourceThread: BranchSeedSourceThread
  journalTurns: readonly InlineChatReferencedTurn[]
  requestedThroughItemId: string | null
  maxBytes?: number
  sourceTruncatedByScan?: boolean
}): ExtractedInlineChatBranchSeed {
  const inheritedTurns =
    parseInlineChatSeedContext(params.sourceThread.seedContextJson)?.turns ?? []
  const fitted = fitMultiHopTurnsWithinBudget(
    inheritedTurns,
    params.journalTurns,
    normalizeSeedByteCap(params.maxBytes),
    { sourceTruncatedByScan: params.sourceTruncatedByScan }
  )
  const seedContext: InlineChatSeedContext = {
    sourceWorkspaceId: params.sourceThread.originWorkspaceId,
    sourceWorktreeIdentityKey: params.sourceThread.originWorktreeIdentityKey,
    sourceThreadId: params.sourceThread.id,
    throughItemId: params.requestedThroughItemId,
    turns: fitted.turns
  }
  return {
    seedContext,
    seedContextJson: JSON.stringify(seedContext),
    truncated: fitted.truncated,
    byteLength: fitted.byteLength
  }
}
