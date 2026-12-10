import { parseMarkdownDocLink } from '../../editor/markdown/documents/markdown-doc-links'
import type { MarkdownSourceLineIndex, MarkdownVisibleSegment } from './markdown-source-coordinates'

export type SpanBuilderContext = {
  readonly source: string
  readonly lineIndex: MarkdownSourceLineIndex
  cursor: number
  readonly visibleParts: string[]
  visibleLength: number
  readonly segments: MarkdownVisibleSegment[]
}

const ASCII_PUNCTUATION_RE = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/
const HTML_ENTITY_RE = /^&(?:#[xX]([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([a-zA-Z][a-zA-Z0-9]{1,31}));/

type MatchedPiece = {
  readonly text: string
  readonly sourceStart: number
  readonly sourceEnd: number
  readonly kind: 'text' | 'atom'
}

export function appendVisibleSegment(
  ctx: SpanBuilderContext,
  text: string,
  sourceStart: number,
  sourceEnd: number,
  kind: MarkdownVisibleSegment['kind'],
  specialInlineKind?: MarkdownVisibleSegment['specialInlineKind']
): void {
  if (text.length === 0) {
    return
  }
  const visibleStart = ctx.visibleLength
  ctx.visibleParts.push(text)
  ctx.visibleLength += text.length
  ctx.segments.push({
    visibleStart,
    visibleEnd: ctx.visibleLength,
    sourceStart,
    sourceEnd: Math.max(sourceStart, sourceEnd),
    kind,
    ...(specialInlineKind ? { specialInlineKind } : {})
  })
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

function matchHtmlEntityAt(
  source: string,
  si: number,
  limitOffset: number,
  value: string,
  vi: number
): { entityLen: number; decodedLen: number } | null {
  const slice = source.slice(si, Math.min(limitOffset, si + 36))
  const match = HTML_ENTITY_RE.exec(slice)
  if (!match) {
    return null
  }
  const entityLen = match[0].length
  if (match[1] !== undefined || match[2] !== undefined) {
    const codePoint =
      match[1] !== undefined ? Number.parseInt(match[1], 16) : Number.parseInt(match[2], 10)
    if (codePoint >= 0 && codePoint <= 0x10ffff) {
      const decoded = codePoint === 0 ? '\uFFFD' : String.fromCodePoint(codePoint)
      return value.startsWith(decoded, vi) ? { entityLen, decodedLen: decoded.length } : null
    }
    return null
  }
  const code = value.charCodeAt(vi)
  const decodedLen = code >= 0xd800 && code <= 0xdbff && vi + 1 < value.length ? 2 : 1
  if (
    value.charAt(vi) === '&' &&
    source.slice(si, si + entityLen) === value.slice(vi, vi + entityLen)
  ) {
    return null
  }
  const nextSourcePos = si + entityLen
  const nextValuePos = vi + decodedLen
  if (nextValuePos >= value.length) {
    return { entityLen, decodedLen }
  }
  if (
    nextSourcePos < limitOffset &&
    (source.charCodeAt(nextSourcePos) === value.charCodeAt(nextValuePos) ||
      source.charAt(nextSourcePos) === '\\' ||
      source.charAt(nextSourcePos) === '&')
  ) {
    return { entityLen, decodedLen }
  }
  return null
}

function tryMatchTextAt(
  value: string,
  source: string,
  startPos: number,
  limitOffset: number
): { endPos: number; pieces: MatchedPiece[] } | null {
  const pieces: MatchedPiece[] = []
  let vi = 0
  let si = startPos
  let runStartVi = -1
  let runStartSi = -1

  const flushRun = (): void => {
    if (runStartVi !== -1) {
      pieces.push({
        text: value.slice(runStartVi, vi),
        sourceStart: runStartSi,
        sourceEnd: si,
        kind: 'text'
      })
      runStartVi = -1
      runStartSi = -1
    }
  }

  while (vi < value.length) {
    if (si >= limitOffset) {
      return null
    }
    const sourceChar = source.charAt(si)
    if (
      sourceChar === '\\' &&
      si + 1 < limitOffset &&
      ASCII_PUNCTUATION_RE.test(source.charAt(si + 1)) &&
      value.charAt(vi) === source.charAt(si + 1)
    ) {
      flushRun()
      pieces.push({ text: value.charAt(vi), sourceStart: si, sourceEnd: si + 2, kind: 'atom' })
      si += 2
      vi += 1
      continue
    }
    if (sourceChar === '&') {
      const entity = matchHtmlEntityAt(source, si, limitOffset, value, vi)
      if (entity) {
        flushRun()
        pieces.push({
          text: value.slice(vi, vi + entity.decodedLen),
          sourceStart: si,
          sourceEnd: si + entity.entityLen,
          kind: 'atom'
        })
        si += entity.entityLen
        vi += entity.decodedLen
        continue
      }
    }
    if (source.charCodeAt(si) === value.charCodeAt(vi)) {
      if (runStartVi === -1) {
        runStartVi = vi
        runStartSi = si
      }
      si += 1
      vi += 1
      continue
    }
    return null
  }
  flushRun()
  return { endPos: si, pieces }
}

export function appendMatchedTextNode(
  ctx: SpanBuilderContext,
  value: string,
  limitOffset: number
): void {
  if (!value) {
    return
  }
  for (let pos = ctx.cursor; pos < limitOffset; pos += 1) {
    const matched = tryMatchTextAt(value, ctx.source, pos, limitOffset)
    if (matched) {
      for (const piece of matched.pieces) {
        appendVisibleSegment(ctx, piece.text, piece.sourceStart, piece.sourceEnd, piece.kind)
      }
      ctx.cursor = matched.endPos
      return
    }
  }
  const fallbackEnd = Math.min(limitOffset, ctx.cursor + value.length)
  appendVisibleSegment(ctx, value, ctx.cursor, fallbackEnd, 'atom')
  ctx.cursor = fallbackEnd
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

export function appendMatchedDocLink(
  ctx: SpanBuilderContext,
  target: string,
  label: string,
  limitOffset: number
): boolean {
  let searchPos = ctx.cursor
  while (searchPos < limitOffset) {
    const openIdx = ctx.source.indexOf('[[', searchPos)
    if (openIdx === -1 || openIdx >= limitOffset) {
      return false
    }
    const closeIdx = ctx.source.indexOf(']]', openIdx + 2)
    if (closeIdx === -1 || closeIdx + 2 > limitOffset) {
      return false
    }
    const parsed = parseMarkdownDocLink(ctx.source.slice(openIdx + 2, closeIdx))
    if (parsed && parsed.target === target) {
      appendVisibleSegment(ctx, label, openIdx, closeIdx + 2, 'atom')
      ctx.cursor = closeIdx + 2
      return true
    }
    searchPos = openIdx + 2
  }
  return false
}
