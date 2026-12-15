import type { InlineChatLineRange } from '../../../../../shared/inline-chat/inline-chat-types'
import type { MarkdownSourceBlock, ParsedMarkdownSourceDocument } from './blocks'
import {
  buildNormalizedVisibleTextMap,
  isMarkdownWhitespaceCode,
  lineColToOffset,
  sourceOffsetsToLineRange,
  type MarkdownSourceLineIndex,
  type MarkdownSpecialInlineKind,
  type MarkdownVisibleSegment
} from './markdown-source-coordinates'

export type CombinedBlockStream = {
  readonly visibleText: string
  readonly segments: readonly MarkdownVisibleSegment[]
}

export type StreamSourceSlice = {
  readonly rawVisibleText: string
  readonly firstContentSourceStart: number | null
  readonly lastContentSourceEnd: number | null
  readonly overlappingSpecialInline: MarkdownSpecialInlineKind | null
}

export type ResolvedStreamRange = {
  readonly range: InlineChatLineRange
  readonly mdBlockStartLine: number
  readonly mdBlockEndLine: number
  readonly blockIndices: readonly number[]
  readonly visibleTextOccurrence: number
  readonly matchedExactScope: boolean
}

export function combineBlockStreams(blocks: readonly MarkdownSourceBlock[]): CombinedBlockStream {
  if (blocks.length === 1) {
    return { visibleText: blocks[0].visibleText, segments: blocks[0].segments }
  }
  const visibleParts: string[] = []
  const segments: MarkdownVisibleSegment[] = []
  let visibleOffset = 0
  let prevEndOffset: number | null = null

  for (const block of blocks) {
    if (prevEndOffset !== null && visibleOffset > 0 && block.visibleText.length > 0) {
      visibleParts.push('\n')
      segments.push({
        visibleStart: visibleOffset,
        visibleEnd: visibleOffset + 1,
        sourceStart: prevEndOffset,
        sourceEnd: Math.max(prevEndOffset, block.sourceStartOffset),
        kind: 'break'
      })
      visibleOffset += 1
    }
    if (block.visibleText.length > 0 || block.segments.length > 0) {
      if (block.visibleText.length > 0) {
        visibleParts.push(block.visibleText)
      }
      for (const seg of block.segments) {
        segments.push({
          ...seg,
          visibleStart: seg.visibleStart + visibleOffset,
          visibleEnd: seg.visibleEnd + visibleOffset
        })
      }
      visibleOffset += block.visibleText.length
      prevEndOffset = block.sourceEndOffset
    }
  }

  return { visibleText: visibleParts.join(''), segments }
}

export function sliceStreamToSourceOffsets(
  stream: CombinedBlockStream,
  selStart: number,
  selEnd: number
): StreamSourceSlice {
  const parts: string[] = []
  let overlappingSpecialInline: MarkdownSpecialInlineKind | null = null
  let pendingBreaks: string[] = []
  let firstContentSourceStart: number | null = null
  let lastContentSourceEnd: number | null = null

  for (const segment of stream.segments) {
    if (segment.sourceEnd <= selStart || segment.sourceStart >= selEnd) {
      continue
    }
    if (segment.kind === 'break') {
      if (firstContentSourceStart !== null) {
        pendingBreaks.push(stream.visibleText.slice(segment.visibleStart, segment.visibleEnd))
      }
      continue
    }
    if (segment.specialInlineKind && !overlappingSpecialInline) {
      overlappingSpecialInline = segment.specialInlineKind
    }
    const visibleLength = segment.visibleEnd - segment.visibleStart
    if (visibleLength <= 0) {
      continue
    }
    const isOneToOne =
      segment.kind === 'text' && segment.sourceEnd - segment.sourceStart === visibleLength
    let pieceSourceStart = segment.sourceStart
    let pieceSourceEnd = segment.sourceEnd
    let piece: string
    if (isOneToOne) {
      pieceSourceStart = Math.max(selStart, segment.sourceStart)
      pieceSourceEnd = Math.min(selEnd, segment.sourceEnd)
      piece = stream.visibleText.slice(
        segment.visibleStart + (pieceSourceStart - segment.sourceStart),
        segment.visibleStart + (pieceSourceEnd - segment.sourceStart)
      )
    } else {
      piece = stream.visibleText.slice(segment.visibleStart, segment.visibleEnd)
    }
    if (piece.length === 0) {
      continue
    }
    if (pendingBreaks.length > 0) {
      parts.push(...pendingBreaks)
      pendingBreaks = []
    }
    parts.push(piece)

    let firstNonWs = 0
    while (firstNonWs < piece.length && isMarkdownWhitespaceCode(piece.charCodeAt(firstNonWs))) {
      firstNonWs += 1
    }
    if (firstNonWs < piece.length) {
      let lastNonWs = piece.length - 1
      while (lastNonWs >= firstNonWs && isMarkdownWhitespaceCode(piece.charCodeAt(lastNonWs))) {
        lastNonWs -= 1
      }
      if (firstContentSourceStart === null) {
        firstContentSourceStart = isOneToOne ? pieceSourceStart + firstNonWs : pieceSourceStart
      }
      lastContentSourceEnd = isOneToOne ? pieceSourceStart + lastNonWs + 1 : pieceSourceEnd
    }
  }

  return {
    rawVisibleText: parts.join('').trim(),
    firstContentSourceStart,
    lastContentSourceEnd,
    overlappingSpecialInline
  }
}

export function findNormalizedOccurrenceIndex(
  haystack: string,
  needle: string,
  targetStartOffset: number,
  targetEndOffset: number,
  chars: readonly { readonly sourceStart: number; readonly sourceEnd: number }[]
): number {
  let occurrence = 0
  let fallbackMatch: number | null = null
  let searchPos = 0
  while (searchPos <= haystack.length - needle.length) {
    const found = haystack.indexOf(needle, searchPos)
    if (found === -1) {
      break
    }
    const endIdx = found + needle.length - 1
    if (
      chars[found].sourceStart === targetStartOffset &&
      chars[endIdx].sourceEnd === targetEndOffset
    ) {
      return occurrence
    }
    if (fallbackMatch === null && chars[found].sourceEnd > targetStartOffset) {
      fallbackMatch = occurrence
    }
    occurrence += 1
    searchPos = found + 1
  }
  return fallbackMatch ?? 0
}

export function findNthNormalizedOccurrence(
  haystack: string,
  needle: string,
  targetOccurrence: number
): number {
  let seen = 0
  let searchPos = 0
  while (searchPos <= haystack.length - needle.length) {
    const found = haystack.indexOf(needle, searchPos)
    if (found === -1) {
      return -1
    }
    if (seen === targetOccurrence) {
      return found
    }
    seen += 1
    searchPos = found + 1
  }
  return -1
}

export function filterSegmentsToLineRange(
  lineIndex: MarkdownSourceLineIndex,
  stream: CombinedBlockStream,
  scopeStartLine: number,
  scopeEndLine: number
): CombinedBlockStream {
  const scopeStartOffset = lineColToOffset(lineIndex, scopeStartLine, 1)
  const endLineLen =
    lineIndex.lines[Math.min(scopeEndLine, lineIndex.lines.length) - 1]?.length ?? 0
  const scopeEndOffset = lineColToOffset(lineIndex, scopeEndLine, endLineLen + 1)
  const segments = stream.segments.filter(
    (seg) => seg.sourceEnd > scopeStartOffset && seg.sourceStart < scopeEndOffset
  )
  return { visibleText: stream.visibleText, segments }
}

export function scopeVisibleOccurrence(
  doc: ParsedMarkdownSourceDocument,
  startLine: number,
  endLine: number,
  range: InlineChatLineRange,
  needle: string
) {
  const blocks = doc.blocks.filter(
    (block) => block.startLine <= endLine && block.endLine >= startLine
  )
  const stream = filterSegmentsToLineRange(
    doc.lineIndex,
    combineBlockStreams(blocks),
    startLine,
    endLine
  )
  const { text, chars } = buildNormalizedVisibleTextMap(stream.visibleText, stream.segments)
  const start = lineColToOffset(doc.lineIndex, range.startLine, range.startCol)
  const end = lineColToOffset(doc.lineIndex, range.endLine, range.endCol)
  const slice = sliceStreamToSourceOffsets(stream, start, end)
  const occurrence = findNormalizedOccurrenceIndex(
    text,
    needle,
    slice.firstContentSourceStart ?? start,
    slice.lastContentSourceEnd ?? end,
    chars
  )
  return { text, occurrence }
}

export function resolveNeedleInBlockStream(
  doc: ParsedMarkdownSourceDocument,
  blocks: readonly MarkdownSourceBlock[],
  stream: CombinedBlockStream,
  normalizedNeedle: string,
  targetOccurrence: number,
  matchedExactScope: boolean,
  streamIsNarrowed = false
): ResolvedStreamRange | null {
  const normalizedMap = buildNormalizedVisibleTextMap(stream.visibleText, stream.segments)
  const matchStartIdx = findNthNormalizedOccurrence(
    normalizedMap.text,
    normalizedNeedle,
    targetOccurrence
  )
  if (matchStartIdx === -1) {
    return null
  }
  const matchEndIdx = matchStartIdx + normalizedNeedle.length - 1
  const sourceStart = normalizedMap.chars[matchStartIdx].sourceStart
  const sourceEnd = normalizedMap.chars[matchEndIdx].sourceEnd
  const range = sourceOffsetsToLineRange(doc.lineIndex, sourceStart, sourceEnd)
  const touchedBlocks = blocks.filter(
    (block) => block.sourceEndOffset > sourceStart && block.sourceStartOffset < sourceEnd
  )
  const enclosing = touchedBlocks.length > 0 ? touchedBlocks : blocks
  const sameEnclosingStream =
    !streamIsNarrowed &&
    enclosing.length === blocks.length &&
    enclosing[0].index === blocks[0].index

  // Recompute occurrence against the returned enclosing block span so {mdBlock*, visibleTextOccurrence} round-trips.
  let visibleTextOccurrence = targetOccurrence
  if (!sameEnclosingStream) {
    const enclosingStream = combineBlockStreams(enclosing)
    const enclosingMap = buildNormalizedVisibleTextMap(
      enclosingStream.visibleText,
      enclosingStream.segments
    )
    visibleTextOccurrence = findNormalizedOccurrenceIndex(
      enclosingMap.text,
      normalizedNeedle,
      sourceStart,
      sourceEnd,
      enclosingMap.chars
    )
  }

  return {
    range,
    mdBlockStartLine: enclosing[0].startLine,
    mdBlockEndLine: enclosing.at(-1)!.endLine,
    blockIndices: enclosing.map((block) => block.index),
    visibleTextOccurrence,
    matchedExactScope
  }
}
