import remarkParse from 'remark-parse'
import type { Editor } from '@tiptap/core'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { forEachRichMarkdownVisibleTextSegment } from '../../editor/rich-markdown/review/rich-markdown-visible-text-map'
import { getRichMarkdownSerializationDocument } from '../../editor/rich-markdown/schema/rich-markdown-trailing-paragraph'
import { unified } from 'unified'
import {
  readGitHubCalloutKind,
  type GitHubCalloutKind
} from '../../../../../shared/github/markdown/github-callouts'
import { MARKDOWN_REMARK_PLUGINS } from '../../editor/markdown-preview/render-tree/markdown-preview-plugins'
import {
  extractHtmlBlockVisibleText,
  findClosingDetailsNodeIndex,
  isNonRenderedHtmlComment,
  createMarkdownSourceLineIndex,
  normalizeMarkdownVisibleText,
  offsetToLineCol,
  type MarkdownSourceLineIndex,
  type MarkdownVisibleSegment
} from './markdown-source-coordinates'
import { extractBlockVisibleSegments, getAstNodeOffsets, type MarkdownAstNode } from './ast-spans'

export type MarkdownBlockKind =
  | 'heading'
  | 'paragraph'
  | 'blockquote'
  | 'bullet-list'
  | 'ordered-list'
  | 'task-list'
  | 'code'
  | 'table'
  | 'thematic-break'
  | 'math'
  | 'html'
  | 'footnote-definition'

export type MarkdownSpecialBlockKind =
  | 'math'
  | 'mermaid'
  | 'footnote'
  | 'thematic-break'
  | 'html'
  | 'carousel'

export type MarkdownSourceBlock = {
  readonly index: number
  readonly kind: MarkdownBlockKind
  /** 1-based inclusive start line (aligned with Markdown Preview data-source-line). */
  readonly startLine: number
  /** 1-based inclusive end line (aligned with Markdown Preview data-source-end-line). */
  readonly endLine: number
  readonly sourceStartOffset: number
  readonly sourceEndOffset: number
  readonly headingLevel?: number
  readonly calloutKind?: GitHubCalloutKind
  readonly codeLanguage?: string | null
  readonly specialBlockKind: MarkdownSpecialBlockKind | null
  readonly isSpecialRenderedBlock: boolean
  readonly visibleText: string
  readonly normalizedVisibleText: string
  readonly segments: readonly MarkdownVisibleSegment[]
}

export type ParsedMarkdownSourceDocument = {
  readonly lineIndex: MarkdownSourceLineIndex
  readonly blocks: readonly MarkdownSourceBlock[]
}

export type MarkdownSourceInput = string | ParsedMarkdownSourceDocument

const NON_RENDERED_TOP_LEVEL_NODE_TYPES = new Set(['yaml', 'toml', 'definition'])
const PARSED_DOCUMENT_CACHE_LIMIT = 8
const MAX_CACHEABLE_SOURCE_LENGTH = 1_000_000

// Reuse Preview's exact remark plugin stack so block spans and transforms stay 1:1 with Preview.
const markdownAstProcessor = unified().use(remarkParse).use(MARKDOWN_REMARK_PLUGINS).freeze()
const parsedDocumentCache = new Map<string, ParsedMarkdownSourceDocument>()

function isNonRenderedTopLevelNode(node: MarkdownAstNode): boolean {
  return (
    NON_RENDERED_TOP_LEVEL_NODE_TYPES.has(node.type) ||
    (node.type === 'html' && isNonRenderedHtmlComment(node.value ?? ''))
  )
}

type Classification = Pick<
  MarkdownSourceBlock,
  'kind' | 'specialBlockKind' | 'headingLevel' | 'calloutKind' | 'codeLanguage'
>

function classifyBlock(node: MarkdownAstNode): Classification | null {
  switch (node.type) {
    case 'heading':
      return {
        kind: 'heading',
        specialBlockKind: null,
        ...(typeof node.depth === 'number' ? { headingLevel: node.depth } : {})
      }
    case 'paragraph':
    case 'table':
      return { kind: node.type, specialBlockKind: null }
    case 'blockquote': {
      const calloutKind = readGitHubCalloutKind(node.data?.hProperties?.dataCallout)
      return {
        kind: 'blockquote',
        specialBlockKind: null,
        ...(calloutKind ? { calloutKind } : {})
      }
    }
    case 'list': {
      const task = node.children?.some((item) => typeof item.checked === 'boolean')
      const kind = node.ordered ? 'ordered-list' : task ? 'task-list' : 'bullet-list'
      return { kind, specialBlockKind: null }
    }
    case 'code': {
      const codeLanguage = node.lang?.trim().toLowerCase() ?? null
      const specialBlockKind =
        codeLanguage === 'mermaid' || codeLanguage === 'carousel' ? codeLanguage : null
      return { kind: 'code', specialBlockKind, codeLanguage }
    }
    case 'thematicBreak':
      return { kind: 'thematic-break', specialBlockKind: 'thematic-break' }
    case 'math':
    case 'html':
      return { kind: node.type, specialBlockKind: node.type }
    case 'footnoteDefinition':
      return { kind: 'footnote-definition', specialBlockKind: 'footnote' }
    default:
      return null
  }
}

function isMarkdownAstNode(value: unknown): value is MarkdownAstNode {
  return (
    typeof value === 'object' && value !== null && 'type' in value && typeof value.type === 'string'
  )
}

function extractNodeVisibleText(node: MarkdownAstNode, lineIndex: MarkdownSourceLineIndex): string {
  if (isNonRenderedTopLevelNode(node)) {
    return ''
  }
  if (node.type === 'html') {
    return extractHtmlBlockVisibleText(node.value ?? '')
  }
  const offsets = getAstNodeOffsets(node, lineIndex)
  if (!offsets) {
    return ''
  }
  return extractBlockVisibleSegments(node, lineIndex, offsets.start, offsets.end).visibleText
}

function buildParsedMarkdownSourceDocument(markdownSource: string): ParsedMarkdownSourceDocument {
  const lineIndex = createMarkdownSourceLineIndex(markdownSource)
  if (lineIndex.normalizedSource.length === 0) {
    return { lineIndex, blocks: [] }
  }
  try {
    return extractParsedDocumentBlocks(lineIndex)
  } catch (error) {
    // Pathological deep nesting (e.g. thousands of nested emphasis/blockquotes) must degrade cleanly, never crash the renderer.
    if (error instanceof RangeError) {
      return { lineIndex, blocks: [] }
    }
    throw error
  }
}

function extractParsedDocumentBlocks(
  lineIndex: MarkdownSourceLineIndex
): ParsedMarkdownSourceDocument {
  const parsed = markdownAstProcessor.parse(lineIndex.parserSource)
  const transformed: unknown = markdownAstProcessor.runSync(parsed, lineIndex.parserSource)
  const children = isMarkdownAstNode(transformed) ? (transformed.children ?? []) : []
  const blocks: MarkdownSourceBlock[] = []

  for (let childIdx = 0; childIdx < children.length; childIdx += 1) {
    const child = children[childIdx]
    if (isNonRenderedTopLevelNode(child)) {
      continue
    }
    const classification = classifyBlock(child)
    const offsets = getAstNodeOffsets(child, lineIndex)
    if (!classification || !offsets) {
      continue
    }
    const { start } = offsets
    let { end } = offsets
    let visibleText: string
    let segments: readonly MarkdownVisibleSegment[] = []
    if (classification.kind === 'html') {
      const close = findClosingDetailsNodeIndex(children, childIdx)
      const last = close < 0 ? null : getAstNodeOffsets(children[close], lineIndex)
      if (last) {
        visibleText = children
          .slice(childIdx, close + 1)
          .map((node) => extractNodeVisibleText(node, lineIndex).trim())
          .filter(Boolean)
          .join('\n')
        childIdx = close
        end = last.end
      } else {
        visibleText = extractHtmlBlockVisibleText(child.value ?? '')
      }
    } else {
      ;({ visibleText, segments } = extractBlockVisibleSegments(child, lineIndex, start, end))
    }
    blocks.push({
      ...classification,
      index: blocks.length,
      startLine: offsetToLineCol(lineIndex, start).line,
      endLine: offsetToLineCol(lineIndex, Math.max(start, end - 1)).line,
      sourceStartOffset: start,
      sourceEndOffset: end,
      isSpecialRenderedBlock: classification.specialBlockKind !== null,
      visibleText,
      normalizedVisibleText: normalizeMarkdownVisibleText(visibleText),
      segments
    })
  }

  return { lineIndex, blocks }
}

export function parseMarkdownSourceDocument(
  source: MarkdownSourceInput
): ParsedMarkdownSourceDocument {
  if (typeof source !== 'string') {
    return source
  }
  const cached = parsedDocumentCache.get(source)
  if (cached) {
    parsedDocumentCache.delete(source)
    parsedDocumentCache.set(source, cached)
    return cached
  }
  const parsed = buildParsedMarkdownSourceDocument(source)
  if (source.length <= MAX_CACHEABLE_SOURCE_LENGTH) {
    parsedDocumentCache.set(source, parsed)
    if (parsedDocumentCache.size > PARSED_DOCUMENT_CACHE_LIMIT) {
      const oldestKey = parsedDocumentCache.keys().next().value
      if (oldestKey !== undefined) {
        parsedDocumentCache.delete(oldestKey)
      }
    }
  }
  return parsed
}

export function extractMarkdownSourceBlocks(source: MarkdownSourceInput): MarkdownSourceBlock[] {
  return [...parseMarkdownSourceDocument(source).blocks]
}

export type ProseMirrorBlockDescriptor = {
  readonly kind: string
  readonly visibleText: string
  readonly headingLevel?: number
  readonly isEmpty?: boolean
  readonly isSyntheticTrailingParagraph?: boolean
}

const BLOCK_HTML_OPEN_TAG_RE =
  /^<(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:\s|\/?>|$)/i

function describeBlock(block: ProseMirrorNode): ProseMirrorBlockDescriptor {
  const kind = block.type.name
  const { latex, value, level } = block.attrs
  if (kind === 'blockMath') {
    return { kind, visibleText: typeof latex === 'string' ? latex : '', isEmpty: false }
  }
  if (kind === 'rawMarkdownHtmlBlock') {
    const raw = typeof value === 'string' ? value : ''
    const isEmpty = isNonRenderedHtmlComment(raw)
    return { kind, visibleText: isEmpty ? '' : extractHtmlBlockVisibleText(raw), isEmpty }
  }
  const parts: string[] = []
  forEachRichMarkdownVisibleTextSegment(block, 0, block.content.size, (segment) => {
    const atom = segment.kind === 'read-only-atom' ? block.nodeAt(segment.from) : null
    if (atom?.type.name === 'rawMarkdownHtmlInline') {
      if (/^<br\s*\/?>$/i.test(String(atom.attrs.value).trim())) {
        parts.push('\n')
      }
    } else {
      parts.push(segment.text)
    }
    return true
  })
  const visibleText = parts.join('')
  if (kind !== 'paragraph') {
    return { kind, visibleText, ...(typeof level === 'number' ? { headingLevel: level } : {}) }
  }
  const first = block.firstChild
  if (
    first?.type.name === 'rawMarkdownHtmlInline' &&
    BLOCK_HTML_OPEN_TAG_RE.test(String(first.attrs.value).trim())
  ) {
    return { kind: 'html', visibleText, isEmpty: false }
  }
  let isEmpty = !visibleText.trim()
  if (isEmpty) {
    block.descendants((node) => {
      if (
        node.isLeaf &&
        !node.isText &&
        !['hardBreak', 'rawMarkdownHtmlInline'].includes(node.type.name)
      ) {
        isEmpty = false
      }
    })
  }
  return { kind, visibleText, isEmpty }
}

export function readProseMirrorTopLevelBlockDescriptors(
  editor: Editor,
  doc = editor.state.doc,
  { childCount } = getRichMarkdownSerializationDocument(editor)
): ProseMirrorBlockDescriptor[] {
  const blocks: ProseMirrorBlockDescriptor[] = []
  doc.forEach((child, _offset, index) => {
    const block = describeBlock(child)
    blocks.push(index < childCount ? block : { ...block, isSyntheticTrailingParagraph: true })
  })
  return blocks
}
