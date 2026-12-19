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
  const { lines } = lineIndex
  const { startLine } = range
  let { endLine, startCol, endCol } = range
  const valid = [startLine, endLine, startCol, endCol].every(
    (value) => Number.isInteger(value) && value >= 1
  )
  if (!valid || startLine > lines.length || endLine < startLine) {
    return null
  }
  // Spec §3.4: Monaco whole-line drag ending at (L+1, col 1) normalizes to end of line L.
  if (endLine > startLine && endCol === 1 && endLine - 1 <= lines.length) {
    endLine -= 1
    endCol = lines[endLine - 1].length + 1
  }
  endLine = Math.min(endLine, lines.length)
  startCol = Math.min(startCol, lines[startLine - 1].length + 1)
  endCol = Math.min(endCol, lines[endLine - 1].length + 1)
  return startLine === endLine && endCol <= startCol
    ? null
    : { startLine, startCol, endLine, endCol }
}

export function contentRange(lines: string[], range: InlineChatLineRange) {
  let { startLine, endLine, startCol, endCol } = range
  if (startLine < 1 || endLine > lines.length || endLine < startLine) {
    return null
  }
  while (startLine < endLine && !lines[startLine - 1].slice(startCol - 1).trim()) {
    startLine++
    startCol = 1
  }
  while (endLine > startLine && !lines[endLine - 1].slice(0, endCol - 1).trim()) {
    endLine--
    endCol = lines[endLine - 1].length + 1
  }
  return startLine === endLine && !lines[startLine - 1].slice(startCol - 1, endCol - 1).trim()
    ? null
    : { startLine, endLine, startCol, endCol }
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
  return /\s/.test(String.fromCharCode(code))
}

export function normalizeMarkdownVisibleText(value: string): string {
  return value.trim().replace(/\s+/g, ' ')
}

export function buildNormalizedVisibleTextMap(
  visibleText: string,
  segments: readonly MarkdownVisibleSegment[] = [
    {
      visibleStart: 0,
      visibleEnd: visibleText.length,
      sourceStart: 0,
      sourceEnd: visibleText.length,
      kind: 'text'
    }
  ]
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

const entities: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' '
}
const entityPattern = /&(?:#[xX]([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([a-zA-Z]+));/g

export function isNonRenderedHtmlComment(value: string): boolean {
  let index = 0
  while (index < value.length) {
    if (isMarkdownWhitespaceCode(value.charCodeAt(index))) {
      index++
      continue
    }
    if (!value.startsWith('<!--', index)) {
      return false
    }
    const close = value.indexOf('-->', index + 4)
    if (close === -1) {
      return true
    }
    index = close + 3
  }
  return true
}

function* htmlTags(html: string) {
  let cursor = 0
  while (cursor < html.length) {
    const start = html.indexOf('<', cursor)
    if (start === -1) {
      break
    }
    const comment = html.startsWith('<!--', start)
    const closing = comment ? '-->' : '>'
    const end = html.indexOf(closing, start + (comment ? 4 : 1))
    if (end === -1 && !comment) {
      break
    }
    cursor = end === -1 ? html.length : end + closing.length
    yield { start, end: cursor, comment }
  }
}

export function extractHtmlBlockVisibleText(html: string): string {
  const parts: string[] = []
  let cursor = 0
  for (const tag of htmlTags(html)) {
    parts.push(html.slice(cursor, tag.start))
    cursor = tag.end
  }
  parts.push(html.slice(cursor))
  const text = parts.join(' ').replace(entityPattern, (full, hex, decimal, name) => {
    if (name) {
      return entities[name.toLowerCase()] ?? full
    }
    const code = Number.parseInt(hex ?? decimal, hex ? 16 : 10)
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full
  })
  return normalizeMarkdownVisibleText(text)
}

function detailsDepth(html: string): number {
  let depth = 0
  for (const tag of htmlTags(html)) {
    if (tag.comment) {
      continue
    }
    const head = html.slice(tag.start, Math.min(tag.end, tag.start + 12))
    if (/^<details[\s/>]/i.test(head)) {
      depth++
    }
    if (/^<\/details[\s/>]/i.test(head)) {
      depth--
    }
  }
  return depth
}

export function findClosingDetailsNodeIndex(
  children: readonly { readonly type: string; readonly value?: string }[],
  openIndex: number
): number {
  let depth = detailsDepth(children[openIndex].value ?? '')
  for (let index = openIndex + 1; depth > 0 && index < children.length; index++) {
    if (children[index].type === 'html') {
      depth += detailsDepth(children[index].value ?? '')
      if (depth <= 0) {
        return index
      }
    }
  }
  return -1
}
