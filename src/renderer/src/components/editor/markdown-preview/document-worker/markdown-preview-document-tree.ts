import type { Root, RootContent, Nodes } from 'hast'
import {
  countMarkdownPreviewNodes,
  getMarkdownPreviewTreeText,
  isMarkdownPreviewBlockTooLarge
} from '../render-tree/markdown-preview-tree-content'

import { splitMarkdownPreviewTable } from '../render-tree/markdown-preview-table-chunks'
import type { Root as MarkdownRoot, Nodes as MarkdownNodes } from 'mdast'
import remarkParse from 'remark-parse'
import remarkRehype from 'remark-rehype'
import rehypeRaw from 'rehype-raw'
import { unified } from 'unified'
import {
  MARKDOWN_REMARK_PLUGINS,
  MARKDOWN_REHYPE_NORMALIZATION_PLUGINS,
  MARKDOWN_REHYPE_EXPANSION_PLUGINS
} from '../render-tree/markdown-preview-plugins'
import {
  MARKDOWN_PREVIEW_DOCUMENT_MAX_NODES,
  MARKDOWN_PREVIEW_BLOCK_MAX_NODES,
  type MarkdownPreviewBlock,
  type MarkdownPreviewDocument,
  type MarkdownPreviewRenderedBlock
} from './markdown-preview-document-types'
import type {
  MarkdownTocItem,
  MarkdownTocLevel
} from '../../markdown/navigation/markdown-table-of-contents'

function assertDocumentBudget(tree: MarkdownRoot | Root): void {
  if (
    countMarkdownPreviewNodes(tree, MARKDOWN_PREVIEW_DOCUMENT_MAX_NODES) >
    MARKDOWN_PREVIEW_DOCUMENT_MAX_NODES
  ) {
    throw new Error('Document exceeds the preview complexity limit.')
  }
}

function collectAnchors(node: RootContent, anchors: string[], headings: MarkdownTocItem[]): void {
  if (node.type !== 'element') {
    return
  }
  const id = node.properties.id
  if (typeof id === 'string') {
    anchors.push(id)
    if (/^h[1-5]$/.test(node.tagName)) {
      const level = Number(node.tagName.slice(1))
      if (isTocLevel(level)) {
        headings.push({ id, level, title: getMarkdownPreviewTreeText(node), children: [] })
      }
    }
  }
  for (const child of node.children) {
    collectAnchors(child, anchors, headings)
  }
}

function isTocLevel(level: number): level is MarkdownTocLevel {
  return level >= 1 && level <= 5
}

function nestHeadings(headings: MarkdownTocItem[]): MarkdownTocItem[] {
  const roots: MarkdownTocItem[] = []
  const stack: MarkdownTocItem[] = []
  for (const heading of headings) {
    while ((stack.at(-1)?.level ?? 0) >= heading.level) {
      stack.pop()
    }
    const parent = stack.at(-1)
    if (parent) {
      parent.children.push(heading)
    } else {
      roots.push(heading)
    }
    stack.push(heading)
  }
  return roots
}

type SourceSpan = readonly [start: number, end: number]
type SourceRange = readonly [startLine: number, startCol: number, endLine: number, endCol: number]
type SourceRow = MarkdownPreviewBlock & {
  readonly sourceSpans?: readonly SourceSpan[]
  readonly sourceRanges?: readonly SourceRange[]
}
export type PreviewSourceDocument = Omit<MarkdownPreviewDocument, 'blocks'> & {
  blocks: SourceRow[]
}

function renderedPreviewSourceRange(node: Nodes): SourceRange | null {
  if (node.type !== 'element' || node.properties['data-inline-chat-structural-container']) {
    return null
  }
  const start = node.properties['data-inline-chat-source-line']
  const end = node.properties['data-inline-chat-source-end-line']
  if (typeof start !== 'number' || typeof end !== 'number') {
    return null
  }
  const startCol = node.properties['data-inline-chat-start-col']
  const endCol = node.properties['data-inline-chat-end-col']
  return [
    start,
    typeof startCol === 'number' ? startCol : 1,
    end,
    typeof endCol === 'number' ? endCol : Infinity
  ]
}

function envelopeBounds(node: Nodes): { sourceLine: number | null; sourceEndLine: number | null } {
  if (node.position) {
    return { sourceLine: node.position.start.line, sourceEndLine: node.position.end.line }
  }
  const children = 'children' in node ? node.children.map(envelopeBounds) : []
  const starts = children.flatMap((child) => (child.sourceLine === null ? [] : [child.sourceLine]))
  const ends = children.flatMap((child) =>
    child.sourceEndLine === null ? [] : [child.sourceEndLine]
  )
  return {
    sourceLine: starts.length
      ? starts.reduce((minimum, line) => Math.min(minimum, line), Infinity)
      : null,
    sourceEndLine: ends.length
      ? ends.reduce((maximum, line) => Math.max(maximum, line), -Infinity)
      : null
  }
}

function sourceBounds(
  node: Nodes
): Pick<SourceRow, 'sourceLine' | 'sourceEndLine' | 'sourceSpans' | 'sourceRanges'> {
  const structural =
    node.type === 'element' && node.properties['data-inline-chat-structural-container']
  const raw =
    node.type === 'element' &&
    (node.tagName === 'div' || node.tagName === 'section') &&
    renderedPreviewSourceRange(node)
  const envelope = envelopeBounds(node)
  if (node.position && !structural && !raw) {
    return envelope
  }
  const spans: SourceSpan[] = []
  const ranges: SourceRange[] = []
  function collect(child: Nodes, quoteStart?: number): void {
    if (child.type !== 'element') {
      return
    }
    const range = renderedPreviewSourceRange(child)
    if (!range) {
      const start = quoteStart ?? (child.tagName === 'blockquote' ? spans.length : undefined)
      child.children.forEach((nested) => collect(nested, start))
      return
    }
    ranges.push(range)
    const span: SourceSpan = [range[0], range[2]]
    const last = spans.at(-1)
    if (quoteStart !== undefined && spans.length > quoteStart && last && last[1] + 1 === span[0]) {
      spans[spans.length - 1] = [last[0], span[1]]
    } else {
      spans.push(span)
    }
  }
  collect(node)
  const sourceSpans: SourceSpan[] = []
  for (const [start, end] of spans.sort((left, right) => left[0] - right[0])) {
    const last = sourceSpans.at(-1)
    if (last && start <= last[1]) {
      sourceSpans[sourceSpans.length - 1] = [last[0], Math.max(end, last[1])]
    } else {
      sourceSpans.push([start, end])
    }
  }
  const sourceRanges = ranges.sort(
    (left, right) => left[0] - right[0] || left[1] - right[1] || left[2] - right[2]
  )
  return { ...envelope, sourceSpans, sourceRanges }
}

export function parseMarkdownPreviewDocument(content: string): {
  tree: Root
  document: PreviewSourceDocument
} {
  const parser = unified().use(remarkParse).use(MARKDOWN_REMARK_PLUGINS)
  const parsed = parser.parse(content)
  assertDocumentBudget(parsed)
  // Raw HTML may span Markdown blocks, so normalize it before dividing the document.
  const containsHtml = hasHtml(parsed)
  // Only the remark pass gets the source; rehype-raw would compute positions from it.
  const transformed = parser.runSync(parsed, content)
  if (!isMarkdownRoot(transformed)) {
    throw new Error('Invalid preview document.')
  }
  const tree = unified()
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(containsHtml ? [rehypeRaw] : [])
    .use(MARKDOWN_REHYPE_NORMALIZATION_PLUGINS)
    .runSync(transformed, { data: { markdownSource: content } })
  assertDocumentBudget(tree)
  tree.children = tree.children.filter(
    (node) => node.type !== 'text' || node.value.trim().length > 0
  )
  tree.children = tree.children.flatMap(splitMarkdownPreviewTable)
  assertDocumentBudget(tree)
  const headings: MarkdownTocItem[] = []
  const blocks = tree.children.map((node, index) => {
    const anchors: string[] = []
    collectAnchors(node, anchors, headings)
    const textLength = getMarkdownPreviewTreeText(node).length
    const bounds = sourceBounds(node)
    return {
      index,
      anchors,
      sourceColumn: bounds.sourceSpans ? undefined : node.position?.start.column,
      estimate: Math.min(1200, Math.max(40, Math.ceil(textLength / 90) * 24 + 32)),
      ...bounds
    }
  })
  return { tree, document: { blocks, toc: nestHeadings(headings) } }
}

function hasHtml(node: MarkdownNodes): boolean {
  if (node.type === 'html') {
    return true
  }
  return 'children' in node && node.children.some((child) => hasHtml(child))
}

const expansion = unified().use(MARKDOWN_REHYPE_EXPANSION_PLUGINS)

export function markdownPreviewBlockHasMath(node: Nodes): boolean {
  if (
    node.type === 'element' &&
    node.properties.className
      ?.toString()
      .match(/(?:^|[, ])(?:language-math|math-inline|math-display)(?:$|[, ])/)
  ) {
    return true
  }
  return 'children' in node && node.children.some(markdownPreviewBlockHasMath)
}

export function renderMarkdownPreviewBlock(
  node: RootContent,
  index: number
): MarkdownPreviewRenderedBlock {
  const sourceTree: Root = { type: 'root', children: [node] }
  const tooLarge = isMarkdownPreviewBlockTooLarge(node)
  if (tooLarge) {
    return { index, tree: { type: 'root', children: [] }, oversized: true }
  }
  const tree = structuredClone(sourceTree)
  const expanded = expansion.runSync(tree)
  if (!isHastRoot(expanded)) {
    throw new Error('Invalid rendered preview block.')
  }
  const oversized =
    countMarkdownPreviewNodes(expanded, MARKDOWN_PREVIEW_BLOCK_MAX_NODES) >
    MARKDOWN_PREVIEW_BLOCK_MAX_NODES
  if (oversized && !markdownPreviewBlockHasMath(node)) {
    return { index, tree: structuredClone(sourceTree), oversized: false }
  }
  return { index, tree: expanded, oversized }
}

export type PreviewOwner = { line: number; index?: number }

export function previewSourceOwner(
  document: PreviewSourceDocument,
  start: number,
  end: number,
  startCol = 1,
  endCol = Infinity
): PreviewOwner | null {
  let first: PreviewOwner | null = null
  for (const block of document.blocks) {
    const { sourceLine, sourceColumn, sourceEndLine, index } = block
    if (sourceLine === null || sourceLine > end || (sourceEndLine ?? sourceLine) < start) {
      continue
    }
    const spans: readonly SourceRange[] =
      sourceColumn === undefined
        ? (block.sourceRanges ??
          block.sourceSpans?.map(([from, to]): SourceRange => [from, 1, to, Infinity]) ??
          [])
        : [[sourceLine, 1, sourceEndLine ?? sourceLine, Infinity]]
    for (const [from, fromCol, to, toCol] of spans) {
      const overlaps =
        (from < end || (from === end && fromCol < endCol)) &&
        (to > start || (to === start && toCol > startCol))
      const line = Math.max(start, from)
      if (
        overlaps &&
        (!first || line < first.line || (line === first.line && sourceColumn !== undefined))
      ) {
        first = { line, index }
        if (line === start && sourceColumn !== undefined) {
          return first
        }
      }
    }
  }
  return first
}

export function previewSourceRow(document: PreviewSourceDocument, line: number) {
  return previewSourceOwner(document, line, line)?.index ?? -1
}

function isMarkdownRoot(node: { type: string }): node is MarkdownRoot {
  return node.type === 'root' && 'children' in node && Array.isArray(node.children)
}

function isHastRoot(node: { type: string }): node is Root {
  return node.type === 'root' && 'children' in node && Array.isArray(node.children)
}
