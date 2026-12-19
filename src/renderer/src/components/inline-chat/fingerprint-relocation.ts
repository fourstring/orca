import { sha256 } from '../../../../shared/hashing/sha256'
import type {
  InlineChatLineRange,
  InlineChatUnanchoredReason,
  ResolvedInlineAnchor
} from '../../../../shared/inline-chat/inline-chat-types'

export const INLINE_CHAT_CONTEXT_LINE_COUNT = 3

export function unanchoredReasonForAnchorKind(
  anchorKind: ResolvedInlineAnchor['anchorKind']
): InlineChatUnanchoredReason {
  if (anchorKind === 'folder') {
    return 'folder-content-changed'
  }
  return anchorKind === 'uncommitted' ? 'uncommitted-modified' : 'modified-in-working-tree'
}

export function withProjectedAnchoredRange(
  anchor: ResolvedInlineAnchor,
  range: InlineChatLineRange
): ResolvedInlineAnchor {
  if (
    anchor.resolution.kind === 'anchored' &&
    anchor.resolution.currentStartLine === range.startLine &&
    anchor.resolution.currentStartCol === range.startCol &&
    anchor.resolution.currentEndLine === range.endLine &&
    anchor.resolution.currentEndCol === range.endCol
  ) {
    return anchor
  }
  return {
    ...anchor,
    resolution: {
      kind: 'anchored',
      currentStartLine: range.startLine,
      currentStartCol: range.startCol,
      currentEndLine: range.endLine,
      currentEndCol: range.endCol
    }
  }
}

export function withProjectedUnanchored(
  anchor: ResolvedInlineAnchor,
  reason: InlineChatUnanchoredReason
): ResolvedInlineAnchor {
  if (anchor.resolution.kind === 'unanchored' && anchor.resolution.reason === reason) {
    return anchor
  }
  return { ...anchor, resolution: { kind: 'unanchored', reason } }
}

const UTF8_ENCODER = new TextEncoder()
const HEX_TABLE: readonly string[] = Array.from({ length: 256 }, (_, value) =>
  value.toString(16).padStart(2, '0')
)

export type BrowserSelectedLinesFingerprint = {
  selectedLinesSha256: string
  contextBefore: string
  contextAfter: string
  selectedLines: string[]
}

export type BrowserRelocateAnchorInput = {
  originalStartLine: number
  startCol: number
  endCol: number
  span: number
  selectedLinesSha256: string
  contextBefore: string
  contextAfter: string
}

export type InlineChatBrowserWindowHashCache = Map<number, readonly string[] | null>

export function sha256HexUtf8(value: string): string {
  const digest = sha256(UTF8_ENCODER.encode(value))
  let hex = ''
  for (let index = 0; index < digest.length; index += 1) {
    hex += HEX_TABLE[digest[index]]
  }
  return hex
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

export function computeBrowserSelectedLinesFingerprint(
  lines: readonly string[],
  startLine: number,
  endLine: number
): BrowserSelectedLinesFingerprint | null {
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
    selectedLinesSha256: sha256HexUtf8(selectedLines.join('\n')),
    contextBefore: lines.slice(beforeStart, startLine - 1).join('\n'),
    contextAfter: lines.slice(endLine, afterEnd).join('\n'),
    selectedLines
  }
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

/**
 * Match anchors created near BOF/EOF when lines were later added outside the file edge,
 * still requiring every original before-context and after-context line to match strictly.
 */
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
    if (beforeLines.slice(-expectedBeforeCount).join('\n') !== expectedBefore) {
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

function getWindowHashesForSpan(
  lines: readonly string[],
  span: number,
  cache?: InlineChatBrowserWindowHashCache,
  deadlineMs?: number
): readonly string[] | null {
  if (cache?.has(span)) {
    return cache.get(span) ?? null
  }
  const lastStartIndex = lines.length - span
  const hashes: string[] = []
  for (let index = 0; index <= lastStartIndex; index += 1) {
    if (deadlineMs !== undefined && (index & 255) === 0 && Date.now() > deadlineMs) {
      cache?.set(span, null)
      return null
    }
    hashes.push(sha256HexUtf8(lines.slice(index, index + span).join('\n')))
  }
  cache?.set(span, hashes)
  return hashes
}

/**
 * Relocate an uncommitted or folder anchor inside normalized LF lines using exact SHA-256 +
 * up to 3 lines of before/after context. Duplicate lines require a unique context match;
 * mismatched or ambiguous context returns null rather than teleporting across blocks.
 */
export function relocateAnchorByHashAndContextInBrowser(
  lines: readonly string[],
  anchor: BrowserRelocateAnchorInput,
  options?: {
    windowHashCache?: InlineChatBrowserWindowHashCache
    deadlineMs?: number
    /** O(1) hint from conservative hunk mapping; accepted only when hash and context both match. */
    hunkMappedStartLine?: number
  }
): InlineChatLineRange | null {
  const { span } = anchor
  if (span < 1 || lines.length < span || anchor.selectedLinesSha256.length === 0) {
    return null
  }
  const expectedBefore = normalizeContextBlock(anchor.contextBefore)
  const expectedAfter = normalizeContextBlock(anchor.contextAfter)
  const originallyContextless =
    anchor.originalStartLine === 1 && expectedBefore.length === 0 && expectedAfter.length === 0

  const toRange = (startLine: number): InlineChatLineRange => ({
    startLine,
    startCol: anchor.startCol,
    endLine: startLine + span - 1,
    endCol: anchor.endCol
  })

  // O(1) fast path: verify hash + exact/boundary context at the hunk-mapped line without scanning the whole file.
  const hintStart = options?.hunkMappedStartLine
  if (hintStart !== undefined && hintStart >= 1 && hintStart + span - 1 <= lines.length) {
    const hintHash = sha256HexUtf8(lines.slice(hintStart - 1, hintStart - 1 + span).join('\n'))
    if (hintHash === anchor.selectedLinesSha256) {
      const hintContext = readWindowContext(lines, hintStart, hintStart + span - 1)
      if (
        (hintContext.before === expectedBefore && hintContext.after === expectedAfter) ||
        matchesBoundaryContext(
          lines,
          hintStart,
          span,
          expectedBefore,
          expectedAfter,
          anchor.originalStartLine
        ) ||
        originallyContextless
      ) {
        return toRange(hintStart)
      }
    }
  }

  const windowHashes = getWindowHashesForSpan(
    lines,
    span,
    options?.windowHashCache,
    options?.deadlineMs
  )
  if (!windowHashes) {
    return null
  }

  const hashMatches: number[] = []
  const exactContextMatches: number[] = []
  for (let index = 0; index < windowHashes.length; index += 1) {
    if (windowHashes[index] !== anchor.selectedLinesSha256) {
      continue
    }
    const startLine = index + 1
    hashMatches.push(startLine)
    const context = readWindowContext(lines, startLine, startLine + span - 1)
    if (context.before === expectedBefore && context.after === expectedAfter) {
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
    return null
  }

  const boundaryMatches = hashMatches.filter((startLine) =>
    matchesBoundaryContext(
      lines,
      startLine,
      span,
      expectedBefore,
      expectedAfter,
      anchor.originalStartLine
    )
  )
  if (boundaryMatches.length === 1) {
    return toRange(boundaryMatches[0])
  }
  if (boundaryMatches.length > 1) {
    return null
  }

  if (hashMatches.length === 1 && originallyContextless) {
    return toRange(hashMatches[0])
  }
  return null
}
