import type { InlineChatLineRange } from '../../../../../shared/inline-chat/inline-chat-types'
import { MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES } from '../../../../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import { isUtf8ByteLengthWithinLimit } from '../../../../../shared/text/utf8-byte-limits'
import {
  normalizeMarkdownVisibleText,
  type MarkdownSourceBlock,
  type ParsedMarkdownSourceDocument
} from '@/components/inline-chat/markdown/markdown-inline-anchor-mapper'
import {
  isMarkdownWhitespaceCode,
  lineColToOffset
} from '@/components/inline-chat/markdown/markdown-source-coordinates'

function endsWithMarkdownWhitespace(value: string): boolean {
  return value.length > 0 && isMarkdownWhitespaceCode(value.charCodeAt(value.length - 1))
}

function startsWithMarkdownWhitespace(value: string): boolean {
  return value.length > 0 && isMarkdownWhitespaceCode(value.charCodeAt(0))
}

/** Count 0-based occurrences of `normalizedNeedle` strictly before `selectedText` within the same scope. */
export function countNormalizedVisibleOccurrencesBefore(
  beforeText: string,
  selectedText: string,
  normalizedNeedle: string
): number {
  if (normalizedNeedle.length === 0 || beforeText.length === 0) {
    return 0
  }
  const beforeNorm = normalizeMarkdownVisibleText(beforeText)
  if (beforeNorm.length === 0) {
    return 0
  }
  const hasBoundarySpace =
    endsWithMarkdownWhitespace(beforeText) || startsWithMarkdownWhitespace(selectedText)
  const selectionStartIdx = beforeNorm.length + (hasBoundarySpace ? 1 : 0)
  const combinedNorm = normalizeMarkdownVisibleText(`${beforeText}${selectedText}`)

  let occurrence = 0
  let searchPos = 0
  while (
    searchPos < selectionStartIdx &&
    searchPos <= combinedNorm.length - normalizedNeedle.length
  ) {
    const found = combinedNorm.indexOf(normalizedNeedle, searchPos)
    if (found === -1 || found >= selectionStartIdx) {
      break
    }
    occurrence += 1
    searchPos = found + 1
  }
  return occurrence
}

export function sliceMarkdownSourceRange(
  doc: ParsedMarkdownSourceDocument,
  range: InlineChatLineRange
): string {
  const startOffset = lineColToOffset(doc.lineIndex, range.startLine, range.startCol)
  const endOffset = lineColToOffset(doc.lineIndex, range.endLine, range.endCol)
  return endOffset > startOffset ? doc.lineIndex.normalizedSource.slice(startOffset, endOffset) : ''
}

export function resolveSpecialMarkdownBlocksFallback(
  doc: ParsedMarkdownSourceDocument,
  blocks: readonly MarkdownSourceBlock[]
): {
  readonly range: InlineChatLineRange
  readonly selectedRawText: string
  readonly mdBlockStartLine: number
  readonly mdBlockEndLine: number
} | null {
  const firstBlock = blocks[0]
  const lastBlock = blocks.at(-1)
  if (!firstBlock || !lastBlock || !blocks.some((block) => block.isSpecialRenderedBlock)) {
    return null
  }
  const startLine = firstBlock.startLine
  const endLine = lastBlock.endLine
  const endCol = (doc.lineIndex.lines[endLine - 1]?.length ?? 0) + 1
  const range: InlineChatLineRange = { startLine, startCol: 1, endLine, endCol }
  const selectedRawText = sliceMarkdownSourceRange(doc, range)
  if (
    selectedRawText.trim().length === 0 ||
    !isUtf8ByteLengthWithinLimit(selectedRawText, MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES)
  ) {
    return null
  }
  return { range, selectedRawText, mdBlockStartLine: startLine, mdBlockEndLine: endLine }
}

export function resolveVerifiedSpecialMarkdownBlockFallback(
  doc: ParsedMarkdownSourceDocument,
  localBlockStart: number,
  localBlockEnd: number,
  lineOffset: number,
  isDisplayMathSelection: boolean
): {
  readonly range: InlineChatLineRange
  readonly selectedRawText: string
  readonly selectedVisibleText: null
  readonly visibleTextOccurrence: null
  readonly mdBlockStartLine: number
  readonly mdBlockEndLine: number
} | null {
  const overlappingBlocks = doc.blocks.filter(
    (block) => block.startLine <= localBlockEnd && block.endLine >= localBlockStart
  )
  if (overlappingBlocks.length !== 1) {
    return null
  }
  const targetBlock = overlappingBlocks[0]
  if (
    !targetBlock.isSpecialRenderedBlock ||
    targetBlock.startLine !== localBlockStart ||
    targetBlock.endLine !== localBlockEnd
  ) {
    return null
  }
  if (isDisplayMathSelection ? targetBlock.kind !== 'math' : targetBlock.kind === 'math') {
    return null
  }
  const fallback = resolveSpecialMarkdownBlocksFallback(doc, overlappingBlocks)
  if (!fallback) {
    return null
  }
  return {
    range: shiftInlineChatLineRange(fallback.range, lineOffset),
    selectedRawText: fallback.selectedRawText,
    selectedVisibleText: null,
    visibleTextOccurrence: null,
    mdBlockStartLine: fallback.mdBlockStartLine + lineOffset,
    mdBlockEndLine: fallback.mdBlockEndLine + lineOffset
  }
}

export function shiftInlineChatLineRange(
  range: InlineChatLineRange,
  offset: number
): InlineChatLineRange {
  if (offset === 0) {
    return range
  }
  return {
    startLine: range.startLine + offset,
    startCol: range.startCol,
    endLine: range.endLine + offset,
    endCol: range.endCol
  }
}
