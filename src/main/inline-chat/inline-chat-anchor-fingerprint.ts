import { createHash } from 'node:crypto'
import { normalizeInlineChatContent } from '../../shared/inline-chat/inline-chat-path-validation'
import { splitNormalizedLines } from '../../shared/inline-chat/git-hunk-line-mapper'
import type { InlineChatLineRange } from '../../shared/inline-chat/inline-chat-types'

export const INLINE_CHAT_CONTEXT_LINE_COUNT = 3

const REPLACEMENT_CHAR = '\uFFFD'
const FATAL_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export type InlineChatSelectedLinesFingerprint = {
  selectedLinesSha256: string
  contextBefore: string
  contextAfter: string
  selectedLines: string[]
}

export type InlineChatTextReadResult =
  | { kind: 'text'; text: string }
  | { kind: 'missing' }
  | { kind: 'lossy-or-binary'; fallbackText: string; invalidUtf8: boolean }

export type RelocateAnchorFingerprintInput = {
  startLine: number
  startCol: number
  endLine: number
  endCol: number
  selectedLinesSha256: string
  contextBefore: string
  contextAfter: string
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

export function verifiedInlineChatContent(text: string, expected?: string): string {
  if (expected === undefined) {
    return text
  }
  const normalized = normalizeInlineChatContent(text)
  if (sha256Hex(normalized) !== expected) {
    throw new Error('The file content has changed. Select the text again and reopen Inline chat.')
  }
  return normalized
}

function stripOneTrailingCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line
}

function normalizeContextBlock(context: string): string {
  if (context.length === 0) {
    return ''
  }
  return context.split('\n').map(stripOneTrailingCr).join('\n')
}

export function hasLossyReplacementChar(text: string): boolean {
  return text.includes(REPLACEMENT_CHAR)
}

export function hasNulChar(text: string): boolean {
  return text.includes('\0')
}

/**
 * Decode raw bytes strictly as UTF-8 while preserving BOM (required by git-hunk-line-mapper).
 * NUL-bearing or invalid UTF-8 buffers return `invalidUtf8: true`; literal U+FFFD returns `invalidUtf8: false`.
 */
export function decodeLosslessUtf8Buffer(buffer: Buffer): InlineChatTextReadResult {
  if (buffer.includes(0)) {
    return { kind: 'lossy-or-binary', fallbackText: '', invalidUtf8: true }
  }
  try {
    const text = FATAL_UTF8_DECODER.decode(buffer)
    if (hasLossyReplacementChar(text)) {
      return { kind: 'lossy-or-binary', fallbackText: text, invalidUtf8: false }
    }
    return { kind: 'text', text }
  } catch {
    return { kind: 'lossy-or-binary', fallbackText: '', invalidUtf8: true }
  }
}

export function validateInlineChatLineRange(range: InlineChatLineRange): void {
  const { startLine, startCol, endLine, endCol } = range
  if (
    !Number.isInteger(startLine) ||
    !Number.isInteger(startCol) ||
    !Number.isInteger(endLine) ||
    !Number.isInteger(endCol) ||
    startLine < 1 ||
    startCol < 1 ||
    endLine < startLine ||
    endCol < 1 ||
    (startLine === endLine && endCol < startCol)
  ) {
    throw new Error(`Invalid inline chat range: ${startLine}:${startCol}-${endLine}:${endCol}`)
  }
}

export function computeSelectedLinesFingerprint(
  lines: readonly string[],
  startLine: number,
  endLine: number
): InlineChatSelectedLinesFingerprint | null {
  if (
    !Number.isInteger(startLine) ||
    !Number.isInteger(endLine) ||
    startLine < 1 ||
    endLine < startLine ||
    endLine > lines.length
  ) {
    return null
  }
  const selectedLines = lines.slice(startLine - 1, endLine)
  const beforeStart = Math.max(0, startLine - 1 - INLINE_CHAT_CONTEXT_LINE_COUNT)
  const afterEnd = Math.min(lines.length, endLine + INLINE_CHAT_CONTEXT_LINE_COUNT)
  return {
    selectedLinesSha256: sha256Hex(selectedLines.join('\n')),
    contextBefore: lines.slice(beforeStart, startLine - 1).join('\n'),
    contextAfter: lines.slice(endLine, afterEnd).join('\n'),
    selectedLines
  }
}

export function computeFingerprintFromSelectedLines(
  selectedLines: readonly string[],
  contextBefore: string,
  contextAfter: string
): InlineChatSelectedLinesFingerprint {
  const normalizedSelected = selectedLines.map(stripOneTrailingCr)
  return {
    selectedLinesSha256: sha256Hex(normalizedSelected.join('\n')),
    contextBefore: normalizeContextBlock(contextBefore),
    contextAfter: normalizeContextBlock(contextAfter),
    selectedLines: normalizedSelected
  }
}

export function normalizedLinesMatch(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) {
    return false
  }
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return false
    }
  }
  return true
}

function readWindowContext(
  lines: readonly string[],
  startLine: number,
  endLine: number
): { beforeLines: string[]; afterLines: string[]; before: string; after: string } {
  const beforeStart = Math.max(0, startLine - 1 - INLINE_CHAT_CONTEXT_LINE_COUNT)
  const afterEnd = Math.min(lines.length, endLine + INLINE_CHAT_CONTEXT_LINE_COUNT)
  const beforeLines = lines.slice(beforeStart, startLine - 1)
  const afterLines = lines.slice(endLine, afterEnd)
  return {
    beforeLines,
    afterLines,
    before: beforeLines.join('\n'),
    after: afterLines.join('\n')
  }
}

function matchesBoundaryContext(
  lines: readonly string[],
  candidateStart: number,
  span: number,
  expectedBefore: string,
  expectedAfter: string,
  originalStartLine: number
): boolean {
  const expectedBeforeCount = Math.min(INLINE_CHAT_CONTEXT_LINE_COUNT, originalStartLine - 1)
  const hasBeforeContext = expectedBeforeCount > 0
  const hasAfterContext = expectedAfter.length > 0
  if (!hasBeforeContext && !hasAfterContext) {
    return false
  }
  const { beforeLines, afterLines, after } = readWindowContext(
    lines,
    candidateStart,
    candidateStart + span - 1
  )
  if (hasBeforeContext) {
    if (beforeLines.length < expectedBeforeCount) {
      return false
    }
    const tailBefore = beforeLines.slice(-expectedBeforeCount).join('\n')
    if (tailBefore !== expectedBefore) {
      return false
    }
  }
  if (hasAfterContext) {
    const expectedAfterLines = expectedAfter.split('\n')
    if (afterLines.length < expectedAfterLines.length) {
      return false
    }
    if (expectedAfterLines.length === INLINE_CHAT_CONTEXT_LINE_COUNT) {
      return after === expectedAfter
    }
    return afterLines.slice(0, expectedAfterLines.length).join('\n') === expectedAfter
  }
  return true
}

/** Per-file memoization mapping span length to 0-based SHA-256 window hashes across anchors. */
export type InlineChatWindowHashCache = Map<number, readonly string[]>

function getWindowHashesForSpan(
  lines: readonly string[],
  span: number,
  cache?: InlineChatWindowHashCache
): readonly string[] {
  const cached = cache?.get(span)
  if (cached) {
    return cached
  }
  const lastStartIndex = lines.length - span
  const hashes: string[] = []
  for (let index = 0; index <= lastStartIndex; index += 1) {
    hashes.push(sha256Hex(lines.slice(index, index + span).join('\n')))
  }
  cache?.set(span, hashes)
  return hashes
}

/**
 * Relocate an uncommitted or folder anchor inside normalized LF lines using exact SHA-256 +
 * up to 3 lines of before/after context. Duplicate lines require unambiguous context matching.
 */
export function relocateAnchorByHashAndContext(
  lines: readonly string[],
  anchor: RelocateAnchorFingerprintInput,
  windowHashCache?: InlineChatWindowHashCache
): InlineChatLineRange | null {
  const span = anchor.endLine - anchor.startLine + 1
  if (span < 1 || lines.length < span) {
    return null
  }
  const expectedBefore = normalizeContextBlock(anchor.contextBefore)
  const expectedAfter = normalizeContextBlock(anchor.contextAfter)

  const toRange = (startLine: number): InlineChatLineRange => ({
    startLine,
    startCol: anchor.startCol,
    endLine: startLine + span - 1,
    endCol: anchor.endCol
  })

  // O(1) fast path for unchanged anchors still sitting at their original line range with intact context.
  if (anchor.startLine >= 1 && anchor.endLine <= lines.length) {
    const atOriginal = computeSelectedLinesFingerprint(lines, anchor.startLine, anchor.endLine)
    if (
      atOriginal &&
      atOriginal.selectedLinesSha256 === anchor.selectedLinesSha256 &&
      atOriginal.contextBefore === expectedBefore &&
      atOriginal.contextAfter === expectedAfter
    ) {
      return toRange(anchor.startLine)
    }
  }

  const hashMatches: number[] = []
  const exactContextMatches: number[] = []
  const windowHashes = getWindowHashesForSpan(lines, span, windowHashCache)
  for (let index = 0; index < windowHashes.length; index += 1) {
    if (windowHashes[index] !== anchor.selectedLinesSha256) {
      continue
    }
    const startLine = index + 1
    hashMatches.push(startLine)
    const ctx = readWindowContext(lines, startLine, startLine + span - 1)
    if (ctx.before === expectedBefore && ctx.after === expectedAfter) {
      exactContextMatches.push(startLine)
    }
  }

  if (hashMatches.length === 0) {
    return null
  }
  if (exactContextMatches.length === 1) {
    return toRange(exactContextMatches[0])
  }
  if (exactContextMatches.length > 1) {
    return exactContextMatches.includes(anchor.startLine) ? toRange(anchor.startLine) : null
  }

  // File-edge boundary check: anchors created within 3 lines of BOF/EOF retain all original context.
  const boundaryMatches = hashMatches.filter((startLine) =>
    matchesBoundaryContext(lines, startLine, span, expectedBefore, expectedAfter, anchor.startLine)
  )
  if (boundaryMatches.length === 1) {
    return toRange(boundaryMatches[0])
  }
  if (boundaryMatches.length > 1) {
    return null
  }

  // Unique hash fallback only when unmoved or truly contextless (line 1 with empty context).
  if (hashMatches.length === 1) {
    const startLine = hashMatches[0]
    const stayedInPlace = startLine === anchor.startLine
    const originallyContextless =
      anchor.startLine === 1 && expectedBefore.length === 0 && expectedAfter.length === 0
    if (stayedInPlace || originallyContextless) {
      return toRange(startLine)
    }
  }
  return null
}

export function splitAndFingerprintText(
  text: string,
  range: InlineChatLineRange
): { lines: string[]; fingerprint: InlineChatSelectedLinesFingerprint } {
  const lines = splitNormalizedLines(text)
  const fingerprint = computeSelectedLinesFingerprint(lines, range.startLine, range.endLine)
  if (!fingerprint) {
    throw new Error(
      `Selection range ${range.startLine}-${range.endLine} exceeds file line count (${lines.length})`
    )
  }
  return { lines, fingerprint }
}
