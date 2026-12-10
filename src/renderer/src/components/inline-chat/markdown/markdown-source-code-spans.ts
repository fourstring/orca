import { skipBlockquotePrefixes } from './markdown-source-line-prefixes'
import {
  appendMatchedTextNode,
  appendVisibleSegment,
  type SpanBuilderContext
} from './markdown-source-text-matcher'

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
