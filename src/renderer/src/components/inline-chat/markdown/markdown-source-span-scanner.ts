import {
  readGitHubCalloutKind,
  type GitHubCalloutKind
} from '../../../../../shared/github/markdown/github-callouts'
import { parseMarkdownDocLinkHref } from '../../editor/markdown/documents/markdown-doc-links'
import { appendMatchedCodeLines, appendMatchedInlineCode } from './markdown-source-code-spans'
import {
  lineColToOffset,
  type MarkdownSourceLineIndex,
  type MarkdownSpecialInlineKind,
  type MarkdownVisibleSegment
} from './markdown-source-coordinates'
import {
  appendMatchedBreak,
  appendMatchedDocLink,
  appendMatchedTextNode,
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

type TraversalContext = SpanBuilderContext & { pendingCalloutKind: GitHubCalloutKind | null }
type OffsetSpan = { start: number; end: number }

const CALLOUT_HEADER_PREFIX_RE = /^(?:[ \t]*>[ \t]?)*\[!([a-z]+)\](?:[ \t]*\n(?:[ \t]*>[ \t]?)*)?/i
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

function extractPlainNodeText(node: MarkdownAstNode): string {
  if (node.type === 'text' || node.type === 'inlineCode') {
    return node.value ?? ''
  }
  return node.children ? node.children.map(extractPlainNodeText).join('') : ''
}

function delimiterLengthForNode(nodeType: string, source: string, pos: number): number {
  if (nodeType === 'strong') {
    return 2
  }
  if (nodeType === 'emphasis') {
    return 1
  }
  return nodeType === 'delete' ? (source.startsWith('~~', pos) ? 2 : 1) : 0
}

function appendLeafAtom(
  ctx: TraversalContext,
  text: string,
  offsets: OffsetSpan | null,
  kind: 'atom' | 'break',
  specialKind?: MarkdownSpecialInlineKind
): void {
  if (text.length > 0) {
    appendVisibleSegment(
      ctx,
      text,
      offsets?.start ?? ctx.cursor,
      offsets?.end ?? ctx.cursor,
      kind,
      specialKind
    )
  }
  advanceCursor(ctx, offsets)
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
      appendLeafAtom(ctx, node.value ?? '', offsets, 'atom', 'inline-math')
      return
    case 'footnoteReference':
      appendLeafAtom(ctx, node.label ?? node.identifier ?? '', offsets, 'atom', 'footnote-ref')
      return
    case 'image':
    case 'imageReference':
      appendLeafAtom(ctx, node.alt ?? '', offsets, 'atom')
      return
    case 'html':
      appendLeafAtom(
        ctx,
        HTML_BR_TAG_RE.test((node.value ?? '').trim()) ? '\n' : '',
        offsets,
        'break'
      )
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
        const header = CALLOUT_HEADER_PREFIX_RE.exec(ctx.source.slice(ctx.cursor, limit))
        if (header && header[1].toLowerCase() === ctx.pendingCalloutKind) {
          ctx.cursor += header[0].length
        }
        ctx.pendingCalloutKind = null
      }
      collectInlineChildren(ctx, node.children, limit)
      advanceCursor(ctx, offsets)
      return
    }
    case 'blockquote': {
      const savedCallout = ctx.pendingCalloutKind
      const calloutKind = readGitHubCalloutKind(node.data?.hProperties?.dataCallout)
      // Only a direct leading paragraph can still carry the raw `[!KIND]` marker in its source span.
      ctx.pendingCalloutKind = node.children?.[0]?.type === 'paragraph' ? calloutKind : null
      collectChildrenWithBlockBreaks(ctx, node.children ?? [], limit)
      ctx.pendingCalloutKind = savedCallout
      advanceCursor(ctx, offsets)
      return
    }
    case 'code':
    case 'math':
      if (offsets) {
        const startLine = node.position?.start.line ?? 1
        const endLine = node.position?.end.line ?? startLine
        appendMatchedCodeLines(ctx, node.type, node.value ?? '', startLine, endLine, offsets)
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
    source: lineIndex.normalizedSource,
    lineIndex,
    cursor: sourceStartOffset,
    visibleParts: [],
    visibleLength: 0,
    segments: [],
    pendingCalloutKind: null
  }
  collectNodeSegments(ctx, node, sourceEndOffset)
  return { visibleText: ctx.visibleParts.join(''), segments: ctx.segments }
}
