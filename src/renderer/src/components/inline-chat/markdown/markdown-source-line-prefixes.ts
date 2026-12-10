import type { GitHubCalloutKind } from '../../../../../shared/github/markdown/github-callouts'
import { appendVisibleSegment, type SpanBuilderContext } from './markdown-source-text-matcher'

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
