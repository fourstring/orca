import { splitNormalizedLines } from '../../../../../shared/inline-chat/git-hunk-line-mapper'
import type { InlineChatLineRange } from '../../../../../shared/inline-chat/inline-chat-types'

export type MarkdownVisibleSegmentKind = 'text' | 'atom' | 'break'

export type MarkdownSpecialInlineKind = 'inline-math' | 'footnote-ref'

/** Maps a contiguous visible-text slice to exact 0-based offsets in the LF-normalized source. */
export type MarkdownVisibleSegment = {
  readonly visibleStart: number
  readonly visibleEnd: number
  readonly sourceStart: number
  readonly sourceEnd: number
  readonly kind: MarkdownVisibleSegmentKind
  readonly specialInlineKind?: MarkdownSpecialInlineKind
}

export type MarkdownSourceLineIndex = {
  readonly normalizedSource: string
  /** Same-length copy of `normalizedSource` with lone interior `\r` replaced by `' '` so remark-parse never splits fake lines. */
  readonly parserSource: string
  readonly lines: readonly string[]
  /** 0-based character offset of column 1 for each 1-based line in `lines`. */
  readonly lineStartOffsets: readonly number[]
}

export type NormalizedVisibleTextCharSource = {
  readonly sourceStart: number
  readonly sourceEnd: number
  readonly isBreak: boolean
  readonly specialInlineKind?: MarkdownSpecialInlineKind
}

export type NormalizedVisibleTextMap = {
  readonly text: string
  readonly chars: readonly NormalizedVisibleTextCharSource[]
}

export function createMarkdownSourceLineIndex(markdownSource: string): MarkdownSourceLineIndex {
  const lines = splitNormalizedLines(markdownSource)
  const normalizedSource = lines.join('\n')
  // Follow Spec §3.4 splitNormalizedLines (lone interior \r stays on one line, unlike Preview/Monaco).
  const parserSource = normalizedSource.includes('\r')
    ? normalizedSource.replace(/\r/g, ' ')
    : normalizedSource
  const lineStartOffsets: number[] = []
  let offset = 0
  for (const line of lines) {
    lineStartOffsets.push(offset)
    offset += line.length + 1
  }
  return { normalizedSource, parserSource, lines, lineStartOffsets }
}

export function normalizeInlineChatLineRange(
  lineIndex: MarkdownSourceLineIndex,
  range: InlineChatLineRange
): InlineChatLineRange | null {
  const lineCount = lineIndex.lines.length
  if (
    lineCount === 0 ||
    !Number.isInteger(range.startLine) ||
    !Number.isInteger(range.endLine) ||
    !Number.isInteger(range.startCol) ||
    !Number.isInteger(range.endCol) ||
    range.startLine < 1 ||
    range.endLine < range.startLine ||
    range.startCol < 1 ||
    range.endCol < 1
  ) {
    return null
  }
  // Spec §3.4: Monaco whole-line drag ending at (L+1, col 1) normalizes to end of line L.
  let endLine = range.endLine
  let endCol = range.endCol
  if (endLine > range.startLine && endCol === 1 && endLine - 1 <= lineCount) {
    endLine -= 1
    endCol = (lineIndex.lines[endLine - 1]?.length ?? 0) + 1
  }
  if (range.startLine > lineCount) {
    return null
  }
  const clampedEndLine = Math.min(endLine, lineCount)
  const startLineLength = lineIndex.lines[range.startLine - 1]?.length ?? 0
  const endLineLength = lineIndex.lines[clampedEndLine - 1]?.length ?? 0
  const startCol = Math.min(range.startCol, startLineLength + 1)
  const clampedEndCol = Math.min(endCol, endLineLength + 1)
  if (clampedEndLine === range.startLine && clampedEndCol <= startCol) {
    return null
  }
  return {
    startLine: range.startLine,
    startCol,
    endLine: clampedEndLine,
    endCol: clampedEndCol
  }
}

export function lineColToOffset(
  lineIndex: MarkdownSourceLineIndex,
  line: number,
  col: number
): number {
  const clampedLine = Math.max(1, Math.min(line, lineIndex.lines.length))
  const lineStart = lineIndex.lineStartOffsets[clampedLine - 1] ?? 0
  const lineLength = lineIndex.lines[clampedLine - 1]?.length ?? 0
  return lineStart + Math.max(0, Math.min(col - 1, lineLength))
}

export function offsetToLineCol(
  lineIndex: MarkdownSourceLineIndex,
  offset: number
): { readonly line: number; readonly col: number } {
  const { lineStartOffsets, lines } = lineIndex
  if (lineStartOffsets.length === 0) {
    return { line: 1, col: 1 }
  }
  const clamped = Math.max(0, Math.min(offset, lineIndex.normalizedSource.length))
  let low = 0
  let high = lineStartOffsets.length - 1
  while (low < high) {
    const mid = (low + high + 1) >> 1
    if (lineStartOffsets[mid] <= clamped) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  const lineStart = lineStartOffsets[low]
  const lineLength = lines[low]?.length ?? 0
  const col = Math.min(clamped - lineStart + 1, lineLength + 1)
  return { line: low + 1, col }
}

export function sourceOffsetsToLineRange(
  lineIndex: MarkdownSourceLineIndex,
  sourceStart: number,
  sourceEnd: number
): InlineChatLineRange {
  const start = offsetToLineCol(lineIndex, sourceStart)
  const end = offsetToLineCol(lineIndex, Math.max(sourceStart, sourceEnd))
  return {
    startLine: start.line,
    startCol: start.col,
    endLine: end.line,
    endCol: end.col
  }
}

export function isMarkdownWhitespaceCode(code: number): boolean {
  return (
    code === 32 ||
    (code >= 9 && code <= 13) ||
    code === 160 ||
    code === 5760 ||
    (code >= 8192 && code <= 8202) ||
    code === 8232 ||
    code === 8233 ||
    code === 8239 ||
    code === 8287 ||
    code === 12288 ||
    code === 65279
  )
}

export function normalizeMarkdownVisibleText(value: string): string {
  const parts: string[] = []
  let previousWasWhitespace = false
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (isMarkdownWhitespaceCode(code)) {
      if (parts.length > 0 && !previousWasWhitespace) {
        parts.push(' ')
      }
      previousWasWhitespace = true
      continue
    }
    parts.push(value.charAt(index))
    previousWasWhitespace = false
  }
  if (parts.at(-1) === ' ') {
    parts.pop()
  }
  return parts.join('')
}

export function buildNormalizedVisibleTextMap(
  visibleText: string,
  segments: readonly MarkdownVisibleSegment[]
): NormalizedVisibleTextMap {
  const chars: NormalizedVisibleTextCharSource[] = []
  const output: string[] = []
  let previousWasWhitespace = false

  for (const segment of segments) {
    const visibleLength = segment.visibleEnd - segment.visibleStart
    if (visibleLength <= 0) {
      continue
    }
    const isOneToOneText =
      segment.kind === 'text' && segment.sourceEnd - segment.sourceStart === visibleLength

    for (let offset = 0; offset < visibleLength; offset += 1) {
      const ch = visibleText.charAt(segment.visibleStart + offset)
      const charSourceStart = isOneToOneText ? segment.sourceStart + offset : segment.sourceStart
      const charSourceEnd = isOneToOneText ? segment.sourceStart + offset + 1 : segment.sourceEnd

      if (isMarkdownWhitespaceCode(ch.charCodeAt(0))) {
        if (output.length > 0 && !previousWasWhitespace) {
          output.push(' ')
          chars.push({
            sourceStart: charSourceStart,
            sourceEnd: charSourceEnd,
            isBreak: segment.kind === 'break',
            ...(segment.specialInlineKind ? { specialInlineKind: segment.specialInlineKind } : {})
          })
        } else if (previousWasWhitespace && chars.length > 0) {
          const last = chars.at(-1)!
          chars[chars.length - 1] = {
            ...last,
            sourceEnd: Math.max(last.sourceEnd, charSourceEnd),
            isBreak: last.isBreak || segment.kind === 'break'
          }
        }
        previousWasWhitespace = true
        continue
      }

      output.push(ch)
      chars.push({
        sourceStart: charSourceStart,
        sourceEnd: charSourceEnd,
        isBreak: false,
        ...(segment.specialInlineKind ? { specialInlineKind: segment.specialInlineKind } : {})
      })
      previousWasWhitespace = false
    }
  }

  if (output.at(-1) === ' ') {
    output.pop()
    chars.pop()
  }

  return { text: output.join(''), chars }
}
