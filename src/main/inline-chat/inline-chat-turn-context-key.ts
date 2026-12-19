import { createHash } from 'node:crypto'
import type { AgentJournalMessageItem } from '../../shared/agent-session/journal/agent-session-journal-types'
import { messageWords } from '../../shared/agent-session/lifecycle/stopping/agent-session-stopped-history'
import {
  buildInlineChatTurnPrompt,
  type InlineChatReferencedTurn,
  type InlineChatSeedContext
} from '../../shared/inline-chat/inline-chat-turn-prompt'
import type {
  InlineChatViewTarget,
  ResolvedInlineAnchorStatus
} from '../../shared/inline-chat/inline-chat-types'
import type { InlineChatAnchorRecord, InlineChatThreadRecord } from './inline-chat-database-types'

export const DEFAULT_INLINE_CHAT_INITIAL_TITLE_MAX_CHARS = 60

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

export type InlineChatTurnContextAnchorState = {
  resolution: ResolvedInlineAnchorStatus
  languageId?: string | null
  currentHeadSha?: string | null
  viewTarget?: InlineChatViewTarget | null
  isDiffOriginalSide?: boolean
  isFromHistoricalCommit?: boolean
}

const sha256Hex = (value: string): string => createHash('sha256').update(value).digest('hex')

export const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export function parseJsonRecord(raw: string | null): Record<string, unknown> | null {
  if (!raw) {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    return isPlainRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

export const computeInlineChatSeedContextHash = (seedContextJson: string | null): string =>
  seedContextJson ? sha256Hex(seedContextJson) : ''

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

export function isSameInlineChatAnchorSnapshot(
  left: InlineChatAnchorRecord,
  right: InlineChatAnchorRecord
): boolean {
  return (
    left.id === right.id &&
    left.anchorKind === right.anchorKind &&
    left.uncommittedState === right.uncommittedState &&
    left.anchorFilePath === right.anchorFilePath &&
    left.startLine === right.startLine &&
    left.startCol === right.startCol &&
    left.endLine === right.endLine &&
    left.endCol === right.endCol &&
    left.selectedLinesSha256 === right.selectedLinesSha256 &&
    left.reanchoredHistory.length === right.reanchoredHistory.length
  )
}

const isReferencedTurn = (value: unknown): value is InlineChatReferencedTurn =>
  isPlainRecord(value) &&
  (value.role === 'user' || value.role === 'assistant') &&
  typeof value.text === 'string'

export function parseInlineChatSeedContext(raw: string | null): InlineChatSeedContext | null {
  const parsed = parseJsonRecord(raw)
  if (!parsed) {
    return null
  }
  const { sourceWorkspaceId, sourceWorktreeIdentityKey, sourceThreadId, throughItemId, turns } =
    parsed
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

export function buildInlineChatAnchorTurnPrompt(
  anchor: InlineChatAnchorRecord,
  thread: Pick<InlineChatThreadRecord, 'seedContextJson'>,
  resolution: ResolvedInlineAnchorStatus,
  resolvedState?: InlineChatTurnContextAnchorState | null
): string {
  return buildInlineChatTurnPrompt({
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
