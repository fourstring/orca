import remarkParse from 'remark-parse'
import { unified } from 'unified'
import {
  readGitHubCalloutKind,
  type GitHubCalloutKind
} from '../../../../../shared/github/markdown/github-callouts'
import { MARKDOWN_REMARK_PLUGINS } from '../../editor/markdown-preview/render-tree/markdown-preview-plugins'
import {
  countDetailsTagNestingDelta,
  extractHtmlBlockVisibleText,
  findClosingDetailsNodeIndex,
  isNonRenderedHtmlComment
} from './markdown-html-block-text'
import {
  createMarkdownSourceLineIndex,
  normalizeMarkdownVisibleText,
  offsetToLineCol,
  type MarkdownSourceLineIndex,
  type MarkdownVisibleSegment
} from './markdown-source-coordinates'
import {
  extractBlockVisibleSegments,
  getAstNodeOffsets,
  type MarkdownAstNode
} from './markdown-source-span-scanner'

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
  if (NON_RENDERED_TOP_LEVEL_NODE_TYPES.has(node.type)) {
    return true
  }
  return node.type === 'html' ? isNonRenderedHtmlComment(node.value ?? '') : false
}

function classifyListKind(node: MarkdownAstNode): MarkdownBlockKind {
  if (node.ordered) {
    return 'ordered-list'
  }
  const hasTaskItem = (node.children ?? []).some((item) => typeof item.checked === 'boolean')
  return hasTaskItem ? 'task-list' : 'bullet-list'
}

function classifyBlock(node: MarkdownAstNode): {
  kind: MarkdownBlockKind
  specialBlockKind: MarkdownSpecialBlockKind | null
  headingLevel?: number
  calloutKind?: GitHubCalloutKind
  codeLanguage?: string | null
} | null {
  switch (node.type) {
    case 'heading':
      return {
        kind: 'heading',
        specialBlockKind: null,
        ...(typeof node.depth === 'number' ? { headingLevel: node.depth } : {})
      }
    case 'paragraph':
      return { kind: 'paragraph', specialBlockKind: null }
    case 'blockquote': {
      const calloutKind = readGitHubCalloutKind(node.data?.hProperties?.dataCallout)
      return {
        kind: 'blockquote',
        specialBlockKind: null,
        ...(calloutKind ? { calloutKind } : {})
      }
    }
    case 'list':
      return { kind: classifyListKind(node), specialBlockKind: null }
    case 'code': {
      const normalizedLang = node.lang?.trim().toLowerCase() ?? null
      let specialBlockKind: MarkdownSpecialBlockKind | null = null
      if (normalizedLang === 'mermaid') {
        specialBlockKind = 'mermaid'
      } else if (normalizedLang === 'carousel') {
        specialBlockKind = 'carousel'
      }
      return { kind: 'code', specialBlockKind, codeLanguage: normalizedLang }
    }
    case 'table':
      return { kind: 'table', specialBlockKind: null }
    case 'thematicBreak':
      return { kind: 'thematic-break', specialBlockKind: 'thematic-break' }
    case 'math':
      return { kind: 'math', specialBlockKind: 'math' }
    case 'html':
      return { kind: 'html', specialBlockKind: 'html' }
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

function lineSpanFromOffsets(
  lineIndex: MarkdownSourceLineIndex,
  sourceStart: number,
  sourceEnd: number
): { startLine: number; endLine: number } {
  const startLine = Math.max(1, offsetToLineCol(lineIndex, sourceStart).line)
  const endLine = Math.max(
    startLine,
    offsetToLineCol(lineIndex, Math.max(sourceStart, sourceEnd - 1)).line
  )
  return { startLine, endLine }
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
    // Coalesce Orca `<details>...\n\nBody\n\n</details>` runs split by CommonMark HTML Type 6.
    if (child.type === 'html') {
      const openDelta = countDetailsTagNestingDelta(child.value ?? '')
      if (openDelta > 0) {
        const closeIdx = findClosingDetailsNodeIndex(children, childIdx, openDelta)
        if (closeIdx !== -1) {
          const startOffsets = getAstNodeOffsets(child, lineIndex)
          const endOffsets = getAstNodeOffsets(children[closeIdx], lineIndex)
          if (startOffsets && endOffsets) {
            const visibleParts: string[] = []
            for (let innerIdx = childIdx; innerIdx <= closeIdx; innerIdx += 1) {
              const part = extractNodeVisibleText(children[innerIdx], lineIndex).trim()
              if (part.length > 0) {
                visibleParts.push(part)
              }
            }
            const visibleText = visibleParts.join('\n')
            const { startLine, endLine } = lineSpanFromOffsets(
              lineIndex,
              startOffsets.start,
              endOffsets.end
            )
            blocks.push({
              index: blocks.length,
              kind: 'html',
              startLine,
              endLine,
              sourceStartOffset: startOffsets.start,
              sourceEndOffset: endOffsets.end,
              specialBlockKind: 'html',
              isSpecialRenderedBlock: true,
              visibleText,
              normalizedVisibleText: normalizeMarkdownVisibleText(visibleText),
              segments: []
            })
            childIdx = closeIdx
            continue
          }
        }
      }
    }

    const classification = classifyBlock(child)
    const offsets = getAstNodeOffsets(child, lineIndex)
    if (!classification || !offsets) {
      continue
    }
    const { startLine, endLine } = lineSpanFromOffsets(lineIndex, offsets.start, offsets.end)
    const extracted =
      classification.kind === 'html'
        ? { visibleText: extractHtmlBlockVisibleText(child.value ?? ''), segments: [] }
        : extractBlockVisibleSegments(child, lineIndex, offsets.start, offsets.end)
    blocks.push({
      index: blocks.length,
      kind: classification.kind,
      startLine,
      endLine,
      sourceStartOffset: offsets.start,
      sourceEndOffset: offsets.end,
      ...(classification.headingLevel !== undefined
        ? { headingLevel: classification.headingLevel }
        : {}),
      ...(classification.calloutKind ? { calloutKind: classification.calloutKind } : {}),
      ...(classification.codeLanguage !== undefined
        ? { codeLanguage: classification.codeLanguage }
        : {}),
      specialBlockKind: classification.specialBlockKind,
      isSpecialRenderedBlock: classification.specialBlockKind !== null,
      visibleText: extracted.visibleText,
      normalizedVisibleText: normalizeMarkdownVisibleText(extracted.visibleText),
      segments: extracted.segments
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
