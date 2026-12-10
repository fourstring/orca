import {
  readGitHubCalloutKind,
  type GitHubCalloutKind
} from '../../../../../shared/github/markdown/github-callouts'
import { parseMarkdownDocLinkHref } from '../../editor/markdown/documents/markdown-doc-links'
import { appendMatchedCodeLines, appendMatchedInlineCode } from './markdown-source-code-spans'
import {
  lineColToOffset,
  offsetToLineCol,
  type MarkdownSourceLineIndex,
  type MarkdownSpecialInlineKind,
  type MarkdownVisibleSegment
} from './markdown-source-coordinates'
import { appendMatchedBreak, skipCalloutHeaderPrefix } from './markdown-source-line-prefixes'
import {
  appendMatchedDocLink,
  appendMatchedTextNode,
  appendSpecialInlineMarker,
  appendVisibleSegment,
  type SpanBuilderContext
} from './markdown-source-text-matcher'

export type MarkdownAstNode = {
  type: string
  value?: string
  depth?: number
  ordered?: boolean | null
  checked?: boolean | null
  lang?: string | null
  url?: string
  alt?: string | null
  identifier?: string
  label?: string | null
  data?: { hProperties?: Record<string, unknown> }
  position?: {
    start: { line: number; column: number; offset?: number }
    end: { line: number; column: number; offset?: number }
  }
  children?: MarkdownAstNode[]
}

type TraversalContext = SpanBuilderContext & {
  pendingCalloutKind: GitHubCalloutKind | null
  blockquoteDepth: number
}
type OffsetSpan = { start: number; end: number }

const ATX_HEADING_PREFIX_RE = /^#{1,6}(?:[ \t]+|$)/
const HTML_BR_TAG_RE = /^<br\s*\/?>$/i

export function getAstNodeOffsets(
  node: MarkdownAstNode,
  lineIndex: MarkdownSourceLineIndex
): OffsetSpan | null {
  if (!node.position) {
    return null
  }
  const { start: s, end: e } = node.position
  const start =
    typeof s.offset === 'number' ? s.offset : lineColToOffset(lineIndex, s.line, s.column)
  const end = typeof e.offset === 'number' ? e.offset : lineColToOffset(lineIndex, e.line, e.column)
  return { start, end: Math.max(start, end) }
}

function advanceCursor(ctx: TraversalContext, offsets: OffsetSpan | null): void {
  if (offsets) {
    ctx.cursor = Math.max(ctx.cursor, offsets.end)
  }
}

function markSpecialInline(
  ctx: TraversalContext,
  offsets: OffsetSpan | null,
  kind: MarkdownSpecialInlineKind
): void {
  appendSpecialInlineMarker(ctx, offsets?.start ?? ctx.cursor, offsets?.end ?? ctx.cursor, kind)
  advanceCursor(ctx, offsets)
}

function extractPlainNodeText(node: MarkdownAstNode): string {
  if (node.type === 'text' || node.type === 'inlineCode') {
    return node.value ?? ''
  }
  return node.children ? node.children.map(extractPlainNodeText).join('') : ''
}

function delimiterLengthForNode(nodeType: string, source: string, pos: number): number {
  if (nodeType === 'emphasis') {
    return 1
  }
  return nodeType === 'strong' || source.startsWith('~~', pos) ? 2 : 1
}

function collectChildrenWithBlockBreaks(
  ctx: TraversalContext,
  children: readonly MarkdownAstNode[],
  limitOffset: number
): void {
  let prevEmittedEnd: number | null = null
  for (const child of children) {
    const beforeLen = ctx.visibleLength
    const childOffsets = getAstNodeOffsets(child, ctx.lineIndex)
    if (prevEmittedEnd !== null && beforeLen > 0) {
      const breakIdx = ctx.segments.length
      const partsIdx = ctx.visibleParts.length
      appendVisibleSegment(ctx, '\n', prevEmittedEnd, childOffsets?.start ?? ctx.cursor, 'break')
      const afterBreakLen = ctx.visibleLength
      collectNodeSegments(ctx, child, limitOffset)
      if (ctx.visibleLength === afterBreakLen) {
        ctx.segments.splice(breakIdx)
        ctx.visibleParts.splice(partsIdx)
        ctx.visibleLength = beforeLen
        continue
      }
      prevEmittedEnd = ctx.segments.at(-1)?.sourceEnd ?? childOffsets?.end ?? ctx.cursor
      continue
    }
    collectNodeSegments(ctx, child, limitOffset)
    if (ctx.visibleLength > beforeLen) {
      prevEmittedEnd = ctx.segments.at(-1)?.sourceEnd ?? childOffsets?.end ?? ctx.cursor
    }
  }
}

function collectInlineChildren(
  ctx: TraversalContext,
  children: readonly MarkdownAstNode[] | undefined,
  limitOffset: number
): void {
  for (const child of children ?? []) {
    collectNodeSegments(ctx, child, limitOffset)
  }
}

function collectLinkOrReference(
  ctx: TraversalContext,
  node: MarkdownAstNode,
  offsets: OffsetSpan | null,
  limit: number
): void {
  if (node.type === 'link') {
    const docTarget = parseMarkdownDocLinkHref(node.url)
    if (
      docTarget !== null &&
      appendMatchedDocLink(ctx, docTarget, extractPlainNodeText(node), limit)
    ) {
      return
    }
  }
  if (offsets) {
    ctx.cursor = Math.max(ctx.cursor, offsets.start)
    const ch = ctx.source.charAt(ctx.cursor)
    if (ch === '[' || (node.type === 'link' && ch === '<')) {
      ctx.cursor += 1
    }
  }
  collectInlineChildren(ctx, node.children, limit)
  advanceCursor(ctx, offsets)
}

function collectNodeSegments(
  ctx: TraversalContext,
  node: MarkdownAstNode,
  limitOffset: number
): void {
  const offsets = getAstNodeOffsets(node, ctx.lineIndex)
  const limit = offsets ? Math.min(limitOffset, offsets.end) : limitOffset

  switch (node.type) {
    case 'text':
      appendMatchedTextNode(ctx, node.value ?? '', limit)
      return
    case 'break':
      appendMatchedBreak(ctx, offsets, limitOffset)
      return
    case 'inlineCode':
      appendMatchedInlineCode(ctx, node.value ?? '', offsets, limit)
      return
    case 'inlineMath':
      markSpecialInline(ctx, offsets, 'inline-math')
      return
    case 'footnoteReference':
      markSpecialInline(ctx, offsets, 'footnote-ref')
      return
    case 'image':
    case 'imageReference':
      advanceCursor(ctx, offsets)
      return
    case 'html':
      if (HTML_BR_TAG_RE.test((node.value ?? '').trim())) {
        appendVisibleSegment(
          ctx,
          '\n',
          offsets?.start ?? ctx.cursor,
          offsets?.end ?? ctx.cursor,
          'break'
        )
      }
      advanceCursor(ctx, offsets)
      return
    case 'link':
    case 'linkReference':
      collectLinkOrReference(ctx, node, offsets, limit)
      return
    case 'strong':
    case 'emphasis':
    case 'delete': {
      if (offsets) {
        ctx.cursor = Math.max(ctx.cursor, offsets.start)
        const delim = delimiterLengthForNode(node.type, ctx.source, ctx.cursor)
        ctx.cursor = Math.min(offsets.end, ctx.cursor + delim)
        collectInlineChildren(ctx, node.children, Math.max(ctx.cursor, offsets.end - delim))
        advanceCursor(ctx, offsets)
        return
      }
      collectInlineChildren(ctx, node.children, limit)
      return
    }
    case 'heading': {
      if (offsets) {
        ctx.cursor = Math.max(ctx.cursor, offsets.start)
        const prefix = ATX_HEADING_PREFIX_RE.exec(ctx.source.slice(ctx.cursor, offsets.end))
        if (prefix) {
          ctx.cursor += prefix[0].length
        }
      }
      collectInlineChildren(ctx, node.children, limit)
      advanceCursor(ctx, offsets)
      return
    }
    case 'paragraph': {
      if (offsets) {
        ctx.cursor = Math.max(ctx.cursor, offsets.start)
      }
      if (ctx.pendingCalloutKind) {
        ctx.cursor = skipCalloutHeaderPrefix(ctx.source, ctx.cursor, limit, ctx.pendingCalloutKind)
        ctx.pendingCalloutKind = null
      }
      collectInlineChildren(ctx, node.children, limit)
      advanceCursor(ctx, offsets)
      return
    }
    case 'blockquote': {
      const savedCallout = ctx.pendingCalloutKind
      const calloutKind = readGitHubCalloutKind(node.data?.hProperties?.dataCallout)
      const firstChild = node.children?.[0]
      const onOpeningLine =
        firstChild?.type === 'paragraph' &&
        typeof node.position?.start.line === 'number' &&
        firstChild.position?.start.line === node.position.start.line
      ctx.pendingCalloutKind = calloutKind && onOpeningLine ? calloutKind : null
      ctx.blockquoteDepth += 1
      collectChildrenWithBlockBreaks(ctx, node.children ?? [], limit)
      ctx.blockquoteDepth -= 1
      ctx.pendingCalloutKind = savedCallout
      advanceCursor(ctx, offsets)
      return
    }
    case 'code':
    case 'math':
      if (offsets) {
        const sLine = offsetToLineCol(ctx.lineIndex, offsets.start).line
        const eLine = offsetToLineCol(ctx.lineIndex, Math.max(offsets.start, offsets.end - 1)).line
        appendMatchedCodeLines(
          ctx,
          node.type,
          node.value ?? '',
          sLine,
          eLine,
          offsets,
          ctx.blockquoteDepth
        )
      }
      return
    case 'tableCell':
      if (offsets) {
        ctx.cursor = Math.max(ctx.cursor, offsets.start)
        while (ctx.cursor < offsets.end && /[| \t]/.test(ctx.source.charAt(ctx.cursor))) {
          ctx.cursor += 1
        }
      }
      collectInlineChildren(ctx, node.children, limit)
      advanceCursor(ctx, offsets)
      return
    default:
      if (node.children) {
        collectChildrenWithBlockBreaks(ctx, node.children, limit)
      }
      advanceCursor(ctx, offsets)
  }
}

export function extractBlockVisibleSegments(
  node: MarkdownAstNode,
  lineIndex: MarkdownSourceLineIndex,
  sourceStartOffset: number,
  sourceEndOffset: number
): { visibleText: string; segments: MarkdownVisibleSegment[] } {
  const ctx: TraversalContext = {
    source: lineIndex.parserSource,
    lineIndex,
    cursor: sourceStartOffset,
    visibleParts: [],
    visibleLength: 0,
    segments: [],
    pendingCalloutKind: null,
    blockquoteDepth: 0
  }
  collectNodeSegments(ctx, node, sourceEndOffset)
  return { visibleText: ctx.visibleParts.join(''), segments: ctx.segments }
}
