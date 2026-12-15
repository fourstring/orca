import type { GitHubCalloutKind } from '../../../../../shared/github/markdown/github-callouts'
import type { MarkdownSourceLineIndex } from './markdown-source-coordinates'
import {
  appendMatchedTextNode,
  appendVisibleSegment,
  type SpanBuilderContext
} from './markdown-source-text-matcher'

const EMPTY_QUOTE_LINE_RE = /^[ \t>]*$/
const ATX_HEADING_PREFIX_RE = /^#{1,6}(?:[ \t]+|$)/
const HTML_BR_TAG_RE = /^<br\s*\/?>$/i

export function appendInlineHtmlBreak(
  ctx: SpanBuilderContext,
  rawHtml: string,
  offsets: { start: number; end: number } | null
): void {
  if (HTML_BR_TAG_RE.test(rawHtml.trim())) {
    appendVisibleSegment(
      ctx,
      '\n',
      offsets?.start ?? ctx.cursor,
      offsets?.end ?? ctx.cursor,
      'break'
    )
  }
  if (offsets) {
    ctx.cursor = Math.max(ctx.cursor, offsets.end)
  }
}

export function delimiterLengthForNode(nodeType: string, source: string, pos: number): number {
  if (nodeType === 'emphasis') {
    return 1
  }
  return nodeType === 'strong' || source.startsWith('~~', pos) ? 2 : 1
}

export function skipAtxHeadingPrefix(
  source: string,
  startPos: number,
  limitOffset: number
): number {
  const prefix = ATX_HEADING_PREFIX_RE.exec(source.slice(startPos, limitOffset))
  return prefix ? startPos + prefix[0].length : startPos
}

export function skipTableCellPrefix(source: string, startPos: number, limitOffset: number): number {
  let pos = startPos
  while (pos < limitOffset && /[| \t]/.test(source.charAt(pos))) {
    pos += 1
  }
  return pos
}

export function hasOnlyEmptyQuoteLinesBefore(
  lineIndex: MarkdownSourceLineIndex,
  fromLine: number,
  beforeLine: number
): boolean {
  for (let lineNo = fromLine; lineNo < beforeLine; lineNo += 1) {
    if (!EMPTY_QUOTE_LINE_RE.test(lineIndex.lines[lineNo - 1] ?? '')) {
      return false
    }
  }
  return true
}

export function findCalloutHeaderLine(
  lineIndex: MarkdownSourceLineIndex,
  startLine: number,
  endLine: number
): number {
  for (let lineNo = startLine; lineNo <= endLine; lineNo += 1) {
    if (!EMPTY_QUOTE_LINE_RE.test(lineIndex.lines[lineNo - 1] ?? '')) {
      return lineNo
    }
  }
  return startLine
}

export function skipLineContinuationPrefix(
  source: string,
  startPos: number,
  limitOffset: number
): number {
  let pos = startPos
  while (pos < limitOffset) {
    const ch = source.charAt(pos)
    if (ch === ' ' || ch === '\t') {
      pos += 1
      continue
    }
    if (ch === '>') {
      pos += 1
      if (pos < limitOffset && (source.charAt(pos) === ' ' || source.charAt(pos) === '\t')) {
        pos += 1
      }
      continue
    }
    break
  }
  return pos
}

/** Linear-time callout header skip (`[!KIND]` on its own line); immune to regex backtracking. */
export function skipCalloutHeaderPrefix(
  source: string,
  startPos: number,
  limitOffset: number,
  expectedKind: GitHubCalloutKind
): number {
  let pos = skipLineContinuationPrefix(source, startPos, limitOffset)
  const marker = `[!${expectedKind}]`
  if (
    pos + marker.length > limitOffset ||
    source.slice(pos, pos + marker.length).toLowerCase() !== marker
  ) {
    return startPos
  }
  pos += marker.length
  while (pos < limitOffset && (source.charAt(pos) === ' ' || source.charAt(pos) === '\t')) {
    pos += 1
  }
  if (pos >= limitOffset) {
    return pos
  }
  if (source.charAt(pos) !== '\n') {
    return startPos
  }
  return skipLineContinuationPrefix(source, pos + 1, limitOffset)
}

export function skipBlockquotePrefixes(rawLine: string, maxDepth: number): number {
  let pos = 0
  let stripped = 0
  while (stripped < maxDepth && pos < rawLine.length) {
    let probe = pos
    while (
      probe < rawLine.length &&
      (rawLine.charAt(probe) === ' ' || rawLine.charAt(probe) === '\t')
    ) {
      probe += 1
    }
    if (probe >= rawLine.length || rawLine.charAt(probe) !== '>') {
      break
    }
    probe += 1
    if (
      probe < rawLine.length &&
      (rawLine.charAt(probe) === ' ' || rawLine.charAt(probe) === '\t')
    ) {
      probe += 1
    }
    pos = probe
    stripped += 1
  }
  return pos
}

export function appendMatchedBreak(
  ctx: SpanBuilderContext,
  offsets: { start: number; end: number } | null,
  limitOffset: number
): void {
  if (offsets) {
    const nextPos = skipLineContinuationPrefix(ctx.source, offsets.end, limitOffset)
    appendVisibleSegment(ctx, '\n', offsets.start, nextPos, 'break')
    ctx.cursor = Math.max(ctx.cursor, nextPos)
    return
  }
  const nlIdx = ctx.source.indexOf('\n', ctx.cursor)
  if (nlIdx !== -1 && nlIdx < limitOffset) {
    const nextPos = skipLineContinuationPrefix(ctx.source, nlIdx + 1, limitOffset)
    appendVisibleSegment(ctx, '\n', nlIdx, nextPos, 'break')
    ctx.cursor = nextPos
    return
  }
  appendVisibleSegment(ctx, '\n', ctx.cursor, ctx.cursor, 'break')
}

const FENCED_CODE_START_RE = /^ {0,3}(?:`{3,}|~{3,})/

export function appendMatchedInlineCode(
  ctx: SpanBuilderContext,
  value: string,
  offsets: { start: number; end: number } | null,
  limitOffset: number
): void {
  if (!offsets) {
    appendMatchedTextNode(ctx, value, limitOffset)
    return
  }
  let innerStart = offsets.start
  let ticks = 0
  while (innerStart + ticks < offsets.end && ctx.source.charAt(innerStart + ticks) === '`') {
    ticks += 1
  }
  innerStart += ticks
  const innerEnd = Math.max(innerStart, offsets.end - ticks)
  const rawInner = ctx.source.slice(innerStart, innerEnd)
  if (
    rawInner.length >= 2 &&
    rawInner.startsWith(' ') &&
    rawInner.endsWith(' ') &&
    rawInner.trim().length > 0
  ) {
    innerStart += 1
  }
  if (value.length > 0) {
    const exactIndex = ctx.source.indexOf(value, innerStart)
    if (exactIndex !== -1 && exactIndex + value.length <= innerEnd) {
      appendVisibleSegment(ctx, value, exactIndex, exactIndex + value.length, 'text')
    } else {
      appendVisibleSegment(ctx, value, innerStart, innerEnd, 'atom')
    }
  }
  ctx.cursor = Math.max(ctx.cursor, offsets.end)
}

export function appendMatchedCodeLines(
  ctx: SpanBuilderContext,
  nodeType: string,
  value: string,
  startLine: number,
  endLine: number,
  offsets: { start: number; end: number },
  blockquoteDepth: number
): void {
  if (!value) {
    return
  }
  // Inspect the node's own slice at offsets.start so list-inline and 4+-space nested-list fences match.
  const sliceAtStart = ctx.source.slice(offsets.start, Math.min(offsets.end, offsets.start + 16))
  const isFenced =
    FENCED_CODE_START_RE.test(sliceAtStart) || (nodeType === 'math' && endLine > startLine)
  const contentStartLine = isFenced ? startLine + 1 : startLine
  const codeLines = value.split('\n')

  for (let idx = 0; idx < codeLines.length; idx += 1) {
    const lineNo = contentStartLine + idx
    const codeLine = codeLines[idx]
    if (idx > 0) {
      const prevLineStart = ctx.lineIndex.lineStartOffsets[lineNo - 2] ?? offsets.start
      const prevLineLen = ctx.lineIndex.lines[lineNo - 2]?.length ?? 0
      const curLineStart = ctx.lineIndex.lineStartOffsets[lineNo - 1] ?? prevLineStart + prevLineLen
      appendVisibleSegment(ctx, '\n', prevLineStart + prevLineLen, curLineStart, 'break')
    }
    if (codeLine.length === 0) {
      continue
    }
    if (lineNo >= 1 && lineNo <= endLine && lineNo <= ctx.lineIndex.lines.length) {
      const rawLineLen = ctx.lineIndex.lines[lineNo - 1].length
      const lineBase = ctx.lineIndex.lineStartOffsets[lineNo - 1]
      const parsedLine = ctx.source.slice(lineBase, lineBase + rawLineLen)
      const quotePrefixLen = skipBlockquotePrefixes(parsedLine, blockquoteDepth)
      const colIdx = parsedLine.indexOf(codeLine, quotePrefixLen)
      if (colIdx !== -1) {
        appendVisibleSegment(
          ctx,
          codeLine,
          lineBase + colIdx,
          lineBase + colIdx + codeLine.length,
          'text'
        )
        continue
      }
    }
    appendVisibleSegment(ctx, codeLine, offsets.start, offsets.end, 'atom')
  }
  ctx.cursor = Math.max(ctx.cursor, offsets.end)
}
