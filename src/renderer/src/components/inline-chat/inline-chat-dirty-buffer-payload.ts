import {
  computeConservativeLineDiffHunks,
  splitNormalizedLines,
  type ConservativeLineDiffOptions
} from '../../../../shared/inline-chat/git-hunk-line-mapper'
import type {
  InlineChatDirtyBufferPayload,
  InlineChatLineDiffHunk,
  InlineChatLineRange
} from '../../../../shared/inline-chat/inline-chat-types'
import {
  MAX_INLINE_CHAT_CONTEXT_BYTES,
  MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES,
  MAX_INLINE_CHAT_DIRTY_HUNKS,
  MAX_INLINE_CHAT_SELECTED_LINES
} from '../../../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import {
  clampUtf8TextPrefix,
  clampUtf8TextTail,
  isUtf8ByteLengthWithinLimit,
  measureUtf8ByteLength
} from '../../../../shared/text/utf8-byte-limits'
import { INLINE_CHAT_CONTEXT_LINE_COUNT } from './inline-chat-fingerprint-relocation'

export type BuildInlineChatDirtyBufferPayloadInput = {
  baselineText: string | null | undefined
  liveText: string | null | undefined
  range: InlineChatLineRange
  diffOptions?: ConservativeLineDiffOptions
}

function areSelectedLinesWithinUtf8Limit(lines: readonly string[], maxBytes: number): boolean {
  let totalBytes = 0
  for (let index = 0; index < lines.length; index += 1) {
    if (index > 0) {
      totalBytes += 1
      if (totalBytes > maxBytes) {
        return false
      }
    }
    const measured = measureUtf8ByteLength(lines[index], { stopAfterBytes: maxBytes - totalBytes })
    if (measured.exceededLimit) {
      return false
    }
    totalBytes += measured.byteLength
  }
  return true
}

/**
 * Build the optional `dirtyBuffer` payload for `inlineChat.create` / `inlineChat.reanchor`.
 * @throws Error when `liveText` exceeds 1 MiB without `baselineText`, when `range` is out of
 * bounds, or when `selectedLines` exceeds the line count or 1 MiB UTF-8 byte limits.
 */
export function buildInlineChatDirtyBufferPayload(
  input: BuildInlineChatDirtyBufferPayloadInput
): InlineChatDirtyBufferPayload | undefined {
  const { baselineText, liveText, range, diffOptions } = input
  if (liveText === null || liveText === undefined) {
    return undefined
  }
  if (baselineText !== null && baselineText !== undefined && liveText === baselineText) {
    return undefined
  }
  if (isUtf8ByteLengthWithinLimit(liveText, MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES)) {
    return { kind: 'full', content: liveText }
  }
  if (baselineText === null || baselineText === undefined) {
    throw new Error(
      'Baseline text is required to build compact hunks for a dirty buffer exceeding 1 MiB'
    )
  }
  const liveLines = splitNormalizedLines(liveText)
  if (
    !Number.isInteger(range.startLine) ||
    !Number.isInteger(range.endLine) ||
    range.startLine < 1 ||
    range.endLine < range.startLine ||
    range.endLine > liveLines.length
  ) {
    throw new Error(
      `Selection range ${range.startLine}-${range.endLine} exceeds buffer line count (${liveLines.length})`
    )
  }
  const selectedLines = liveLines.slice(range.startLine - 1, range.endLine)
  if (
    selectedLines.length > MAX_INLINE_CHAT_SELECTED_LINES ||
    !areSelectedLinesWithinUtf8Limit(selectedLines, MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES)
  ) {
    throw new Error('Selected lines exceed the 1 MiB inline chat dirty buffer limit')
  }
  const beforeStart = Math.max(0, range.startLine - 1 - INLINE_CHAT_CONTEXT_LINE_COUNT)
  const afterEnd = Math.min(liveLines.length, range.endLine + INLINE_CHAT_CONTEXT_LINE_COUNT)
  const rawBefore = liveLines.slice(beforeStart, range.startLine - 1).join('\n')
  const rawAfter = liveLines.slice(range.endLine, afterEnd).join('\n')
  const contextBefore = isUtf8ByteLengthWithinLimit(rawBefore, MAX_INLINE_CHAT_CONTEXT_BYTES)
    ? rawBefore
    : clampUtf8TextTail(rawBefore, MAX_INLINE_CHAT_CONTEXT_BYTES).text
  const contextAfter = isUtf8ByteLengthWithinLimit(rawAfter, MAX_INLINE_CHAT_CONTEXT_BYTES)
    ? rawAfter
    : clampUtf8TextPrefix(rawAfter, MAX_INLINE_CHAT_CONTEXT_BYTES)

  const computedHunks = computeConservativeLineDiffHunks(baselineText, liveText, diffOptions)
  let hunks: InlineChatLineDiffHunk[]
  if (computedHunks.length <= MAX_INLINE_CHAT_DIRTY_HUNKS) {
    hunks = computedHunks
  } else {
    const baselineLines = splitNormalizedLines(baselineText)
    hunks = [
      {
        oldStart: baselineLines.length > 0 ? 1 : 0,
        oldCount: baselineLines.length,
        newStart: liveLines.length > 0 ? 1 : 0,
        newCount: liveLines.length
      }
    ]
  }
  return { kind: 'hunks', hunks, selectedLines, contextBefore, contextAfter }
}
