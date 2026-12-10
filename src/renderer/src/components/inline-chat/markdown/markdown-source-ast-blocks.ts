import remarkParse from 'remark-parse'
import { unified } from 'unified'
import {
  readGitHubCalloutKind,
  type GitHubCalloutKind
} from '../../../../../shared/github/markdown/github-callouts'
import { MARKDOWN_REMARK_PLUGINS } from '../../editor/markdown-preview/render-tree/markdown-preview-plugins'
import {
  createMarkdownSourceLineIndex,
  isMarkdownWhitespaceCode,
  normalizeMarkdownVisibleText,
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

const NON_RENDERED_TOP_LEVEL_NODE_TYPES = new Set(['yaml', 'toml', 'definition'])

// Reuse Preview's exact remark plugin stack so block spans and transforms stay 1:1 with Preview.
const markdownAstProcessor = unified().use(remarkParse).use(MARKDOWN_REMARK_PLUGINS).freeze()

export function isNonRenderedHtmlComment(value: string): boolean {
  let index = 0
  while (index < value.length) {
    while (index < value.length && isMarkdownWhitespaceCode(value.charCodeAt(index))) {
      index += 1
    }
    if (index >= value.length) {
      return true
    }
    if (!value.startsWith('<!--', index)) {
      return false
    }
    const closeIndex = value.indexOf('-->', index + 4)
    if (closeIndex === -1) {
      return true
    }
    index = closeIndex + 3
  }
  return true
}

function isNonRenderedTopLevelNode(node: MarkdownAstNode): boolean {
  if (NON_RENDERED_TOP_LEVEL_NODE_TYPES.has(node.type)) {
    return true
  }
  if (node.type === 'html') {
    return isNonRenderedHtmlComment(node.value ?? '')
  }
  return false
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

function extractHtmlBlockVisibleText(rawHtml: string): string {
  const withoutComments = rawHtml.replace(/<!--[\s\S]*?-->/g, ' ')
  const withoutTags = withoutComments.replace(/<[^>]+>/g, ' ')
  return normalizeMarkdownVisibleText(withoutTags)
}

function isMarkdownAstNode(value: unknown): value is MarkdownAstNode {
  return (
    typeof value === 'object' && value !== null && 'type' in value && typeof value.type === 'string'
  )
}

export function parseMarkdownSourceDocument(markdownSource: string): ParsedMarkdownSourceDocument {
  const lineIndex = createMarkdownSourceLineIndex(markdownSource)
  if (lineIndex.normalizedSource.length === 0) {
    return { lineIndex, blocks: [] }
  }
  const parsed = markdownAstProcessor.parse(lineIndex.normalizedSource)
  const transformed: unknown = markdownAstProcessor.runSync(parsed, lineIndex.normalizedSource)
  const children = isMarkdownAstNode(transformed) ? (transformed.children ?? []) : []
  const blocks: MarkdownSourceBlock[] = []

  for (const child of children) {
    if (isNonRenderedTopLevelNode(child)) {
      continue
    }
    const classification = classifyBlock(child)
    const offsets = getAstNodeOffsets(child, lineIndex)
    if (!classification || !offsets || !child.position) {
      continue
    }
    const startLine = Math.max(1, child.position.start.line)
    const endLine = Math.max(startLine, child.position.end.line)
    const extracted =
      classification.kind === 'html'
        ? { visibleText: extractHtmlBlockVisibleText(child.value ?? ''), segments: [] }
        : extractBlockVisibleSegments(child, lineIndex, offsets.start, offsets.end)
    const normalizedVisibleText = normalizeMarkdownVisibleText(extracted.visibleText)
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
      normalizedVisibleText,
      segments: extracted.segments
    })
  }

  return { lineIndex, blocks }
}

export function extractMarkdownSourceBlocks(markdownSource: string): MarkdownSourceBlock[] {
  return [...parseMarkdownSourceDocument(markdownSource).blocks]
}
