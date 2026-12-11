import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { parseMarkdownDocLink } from '../../editor/markdown/documents/markdown-doc-links'
import type {
  MarkdownSourceLineIndex,
  MarkdownSpecialInlineKind,
  MarkdownVisibleSegment
} from './markdown-source-coordinates'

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
const MAX_NAMED_ENTITY_CACHE_SIZE = 256
const htmlEntityDecoderProcessor = unified().use(remarkParse).freeze()
const COMMON_NAMED_ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&AMP;': '&',
  '&lt;': '<',
  '&LT;': '<',
  '&gt;': '>',
  '&GT;': '>',
  '&quot;': '"',
  '&QUOT;': '"',
  '&apos;': "'",
  '&nbsp;': '\u00A0'
}
const decodedNamedEntityCache = new Map<string, string>()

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
  specialInlineKind?: MarkdownSpecialInlineKind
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

export function appendSpecialInlineMarker(
  ctx: SpanBuilderContext,
  sourceStart: number,
  sourceEnd: number,
  specialInlineKind: MarkdownSpecialInlineKind
): void {
  ctx.segments.push({
    visibleStart: ctx.visibleLength,
    visibleEnd: ctx.visibleLength,
    sourceStart,
    sourceEnd: Math.max(sourceStart, sourceEnd),
    kind: 'atom',
    specialInlineKind
  })
}

function decodeNamedHtmlEntity(rawEntity: string): string | null {
  const common = COMMON_NAMED_ENTITIES[rawEntity]
  if (common !== undefined) {
    return common
  }
  const cached = decodedNamedEntityCache.get(rawEntity)
  if (cached !== undefined) {
    decodedNamedEntityCache.delete(rawEntity)
    decodedNamedEntityCache.set(rawEntity, cached)
    return cached
  }
  // Wrap with literal `x` so decoded characters like `#`, `>`, or `*` never trigger Markdown block syntax.
  const tree = htmlEntityDecoderProcessor.parse(`x${rawEntity}x`)
  const paragraph = tree.children[0]
  const textNode = paragraph?.type === 'paragraph' ? paragraph.children[0] : undefined
  const inner =
    textNode?.type === 'text' && textNode.value.startsWith('x') && textNode.value.endsWith('x')
      ? textNode.value.slice(1, -1)
      : null
  if (inner === null || inner === rawEntity) {
    return null
  }
  decodedNamedEntityCache.set(rawEntity, inner)
  if (decodedNamedEntityCache.size > MAX_NAMED_ENTITY_CACHE_SIZE) {
    const oldest = decodedNamedEntityCache.keys().next().value
    if (oldest !== undefined) {
      decodedNamedEntityCache.delete(oldest)
    }
  }
  return inner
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
  const decoded = decodeNamedHtmlEntity(match[0])
  if (decoded !== null && value.startsWith(decoded, vi)) {
    return { entityLen, decodedLen: decoded.length }
  }
  return null
}

function tryMatchTextAt(
  value: string,
  source: string,
  startPos: number,
  limitOffset: number,
  budget: { remaining: number }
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
    if (si >= limitOffset || budget.remaining <= 0) {
      return null
    }
    budget.remaining -= 1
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

function hasEscapeOrEntityBefore(source: string, from: number, to: number): boolean {
  for (let idx = from; idx < to; idx += 1) {
    const code = source.charCodeAt(idx)
    if (code === 92 || code === 38) {
      return true
    }
  }
  return false
}

export function appendMatchedTextNode(
  ctx: SpanBuilderContext,
  value: string,
  limitOffset: number
): void {
  if (!value) {
    return
  }
  // Fast path: native indexOf matches ordinary text nodes in O(1)/O(N) without character loops.
  const literalIdx = ctx.source.indexOf(value, ctx.cursor)
  if (
    literalIdx !== -1 &&
    literalIdx + value.length <= limitOffset &&
    !hasEscapeOrEntityBefore(ctx.source, ctx.cursor, literalIdx)
  ) {
    appendVisibleSegment(ctx, value, literalIdx, literalIdx + value.length, 'text')
    ctx.cursor = literalIdx + value.length
    return
  }

  const firstCode = value.charCodeAt(0)
  const budget = { remaining: Math.max(4096, (limitOffset - ctx.cursor) * 4) }
  for (let pos = ctx.cursor; pos < limitOffset && budget.remaining > 0; pos += 1) {
    const code = ctx.source.charCodeAt(pos)
    if (code !== firstCode && code !== 92 && code !== 38) {
      continue
    }
    const matched = tryMatchTextAt(value, ctx.source, pos, limitOffset, budget)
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
