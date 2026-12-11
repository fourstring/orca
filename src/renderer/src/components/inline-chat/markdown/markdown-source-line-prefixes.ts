import type { GitHubCalloutKind } from '../../../../../shared/github/markdown/github-callouts'
import type { MarkdownSourceLineIndex } from './markdown-source-coordinates'
import { appendVisibleSegment, type SpanBuilderContext } from './markdown-source-text-matcher'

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
