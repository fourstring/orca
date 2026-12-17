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
import { unified } from 'unified'
import {
  MARKDOWN_REMARK_PLUGINS,
  MARKDOWN_REHYPE_NORMALIZATION_PLUGINS,
  MARKDOWN_REHYPE_EXPANSION_PLUGINS,
  rehypeMarkdownPreviewRaw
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

const [docMax, blkMax] = [MARKDOWN_PREVIEW_DOCUMENT_MAX_NODES, MARKDOWN_PREVIEW_BLOCK_MAX_NODES]
function assertDocumentBudget(tree: MarkdownRoot | Root): void {
  if (countMarkdownPreviewNodes(tree, docMax) > docMax) {
    throw new Error('Document exceeds the preview complexity limit.')
  }
}

const isTocLevel = (level: number): level is MarkdownTocLevel => level >= 1 && level <= 5

function collectAnchors(node: RootContent, anchors: string[], headings: MarkdownTocItem[]): void {
  if (node.type !== 'element') {
    return
  }
  const [id, level] = [node.properties.id, /^h[1-5]$/.test(node.tagName) ? +node.tagName[1] : 0]
  if (typeof id === 'string') {
    anchors.push(id)
    if (isTocLevel(level)) {
      headings.push({ id, level, title: getMarkdownPreviewTreeText(node), children: [] })
    }
  }
  node.children.forEach((child) => collectAnchors(child, anchors, headings))
}

function nestHeadings(headings: MarkdownTocItem[]): MarkdownTocItem[] {
  const [roots, stack]: [MarkdownTocItem[], MarkdownTocItem[]] = [[], []]
  for (const heading of headings) {
    while ((stack.at(-1)?.level ?? 0) >= heading.level) {
      stack.pop()
    }
    ;(stack.at(-1)?.children ?? roots).push(heading)
    stack.push(heading)
  }
  return roots
}

type SourceSpan = readonly [start: number, end: number]
export type PreviewSourceRange = readonly [number, number, number, number]
type SourceRow = MarkdownPreviewBlock & {
  readonly sourceSpans?: readonly SourceSpan[]
  readonly sourceRanges?: readonly PreviewSourceRange[]
}
export type PreviewSourceDocument = Omit<MarkdownPreviewDocument, 'blocks'> & {
  blocks: SourceRow[]
}

const pfxRe = /^(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t])))*/
const cmpPt = (al: number, ac: number, bl: number, bc: number) => al - bl || ac - bc

export const parsePreviewSourceRanges = (value: unknown): PreviewSourceRange[] =>
  typeof value === 'string' && value
    ? value.split(',').flatMap((part) => {
        const n = part.split(':').map(Number)
        return n.length === 4 && n.every(Number.isFinite) ? [[n[0], n[1], n[2], n[3]]] : []
      })
    : []

type R = PreviewSourceRange
export const previewSourceRangeOverlaps = (
  [f, fc, t, tc]: R,
  s: number,
  e: number,
  sc: number,
  ec: number
) => (f < e || (f === e && fc < ec)) && (t > s || (t === s && tc > sc))

export function subtractPreviewComments(
  base: PreviewSourceRange,
  comments: readonly PreviewSourceRange[],
  lines: readonly string[]
): PreviewSourceRange[] {
  if (!comments.length) {
    return [base]
  }
  const [sL, sC, eL, eC] = base
  const q = (pfxRe.exec((lines[sL - 1] ?? '').slice(0, sC - 1))?.[0].match(/>/g) ?? []).length
  const lead = new RegExp(`^(?:[ \\t]*>){0,${q}}[ \\t]*`)
  const out: PreviewSourceRange[] = []
  let [curL, curC] = [sL, sC]
  const add = (bl: number, bc: number) => {
    if (cmpPt(curL, curC, bl, bc) >= 0) {
      return
    }
    const rows = lines.slice(curL - 1, bl).map((r, k) => {
      const from = k ? lead.exec(r)![0].length : Math.max(0, curC - 1)
      const to = curL + k === bl ? Math.min(r.length, bc - 1) : r.length
      return ' '.repeat(from) + (from < to ? r.slice(from, to) : '')
    })
    const [f, l] = [rows.findIndex((x) => x.trim()), rows.findLastIndex((x) => x.trim())]
    if (f !== -1) {
      const [rf, rl] = [rows[f], rows[l]]
      out.push([curL + f, rf.length - rf.trimStart().length + 1, curL + l, rl.trimEnd().length + 1])
    }
  }
  for (const [cl, cc, el, ec] of [...comments].sort((a, b) => cmpPt(a[0], a[1], b[0], b[1]))) {
    if (cmpPt(cl, cc, eL, eC) < 0 && cmpPt(el, ec, curL, curC) > 0) {
      add(cl, cc)
      ;[curL, curC] = [el, ec]
    }
  }
  return (add(eL, eC), out)
}

const [icLine, icEnd, icSCol, icECol, icCmt, icStruct] =
  'source-line,source-end-line,start-col,end-col,comments,structural-container'
    .split(',')
    .map((k) => `data-inline-chat-${k}`)

function renderedPreviewSourceRange(node: Nodes): PreviewSourceRange | null {
  const p = node.type === 'element' ? node.properties : null
  if (!p || p[icStruct]) {
    return null
  }
  const [s, e, sc, ec] = [p[icLine], p[icEnd], p[icSCol], p[icECol]]
  return typeof s === 'number' && typeof e === 'number'
    ? [s, typeof sc === 'number' ? sc : 1, e, typeof ec === 'number' ? ec : Infinity]
    : null
}

function envelopeBounds(node: Nodes): { sourceLine: number | null; sourceEndLine: number | null } {
  if (node.position) {
    return { sourceLine: node.position.start.line, sourceEndLine: node.position.end.line }
  }
  const ch = 'children' in node ? node.children.map(envelopeBounds) : []
  const m = (k: 'sourceLine' | 'sourceEndLine', fn: typeof Math.min) =>
    ch.reduce<number | null>((a, c) => (c[k] === null ? a : a === null ? c[k] : fn(a, c[k])), null)
  return { sourceLine: m('sourceLine', Math.min), sourceEndLine: m('sourceEndLine', Math.max) }
}

function sourceBounds(node: Nodes, lines: readonly string[]) {
  const p = node.type === 'element' ? node.properties : null
  const scoped =
    !!p && (!!p[icStruct] || typeof p[icCmt] === 'string' || !!renderedPreviewSourceRange(node))
  const envelope = envelopeBounds(node)
  if (node.position && !scoped) {
    return envelope
  }
  const [spans, ranges] = [Array<SourceSpan>(), Array<PreviewSourceRange>()]
  const sourceSpans: SourceSpan[] = []
  const collect = (child: Nodes, qStart?: number): void => {
    if (child.type !== 'element') {
      return
    }
    const base = renderedPreviewSourceRange(child)
    if (!base) {
      const start = qStart ?? (child.tagName === 'blockquote' ? spans.length : undefined)
      child.children.forEach((nested) => collect(nested, start))
      return
    }
    const comments = parsePreviewSourceRanges(child.properties[icCmt])
    for (const r of comments.length ? subtractPreviewComments(base, comments, lines) : [base]) {
      ranges.push(r)
      const last = spans.at(-1)
      const merge = qStart !== undefined && spans.length > qStart && last?.[1] === r[0] - 1
      spans[merge ? spans.length - 1 : spans.length] = [merge && last ? last[0] : r[0], r[2]]
    }
  }
  collect(node)
  for (const [start, end] of spans.sort((left, right) => left[0] - right[0])) {
    const last = sourceSpans.at(-1)
    const merge = !!last && start <= last[1]
    sourceSpans[merge ? sourceSpans.length - 1 : sourceSpans.length] =
      merge && last ? [last[0], Math.max(end, last[1])] : [start, end]
  }
  const sourceRanges = ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2])
  return { ...envelope, sourceSpans, sourceRanges }
}

function splitTable(node: RootContent): RootContent[] {
  if (node.type !== 'element' || node.tagName !== 'table') {
    return [node]
  }
  const cmts = parsePreviewSourceRanges(node.properties[icCmt])
  const raw = Object.entries(node.properties).filter(([k]) => !k.startsWith('data-inline-chat-'))
  const chunks = splitMarkdownPreviewTable({ ...node, properties: Object.fromEntries(raw) })
  return chunks.length <= 1
    ? [node]
    : chunks.map((c) => {
        if (c.type !== 'element' || !c.position) {
          return c
        }
        const [{ start: s, end: e }, ov] = [c.position, previewSourceRangeOverlaps]
        const cmt = cmts
          .filter((r) => ov(r, s.line, e.line, s.column, e.column))
          .map((r) => r.join(':'))
          .join(',')
        const ic = { [icLine]: s.line, [icEnd]: e.line, [icSCol]: s.column, [icECol]: e.column }
        return { ...c, properties: { ...c.properties, ...ic, ...(cmt && { [icCmt]: cmt }) } }
      })
}

export function parseMarkdownPreviewDocument(content: string) {
  const parser = unified().use(remarkParse).use(MARKDOWN_REMARK_PLUGINS)
  const parsed = parser.parse(content)
  assertDocumentBudget(parsed)
  // Raw HTML may span Markdown blocks, so normalize it before dividing the document.
  const containsHtml = hasHtml(parsed)
  // Only the remark pass gets the source; rehype-raw would compute positions from it.
  const transformed = parser.runSync(parsed, content)
  if (!isRoot<MarkdownRoot>(transformed)) {
    throw new Error('Invalid preview document.')
  }
  const tree = unified()
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(containsHtml ? [rehypeMarkdownPreviewRaw] : [])
    .use(MARKDOWN_REHYPE_NORMALIZATION_PLUGINS)
    .runSync(transformed, { data: { markdownSource: content } })
  assertDocumentBudget(tree)
  tree.children = tree.children
    .filter((n) => n.type !== 'text' || n.value.trim().length > 0)
    .flatMap(splitTable)
  assertDocumentBudget(tree)
  const [headings, lines] = [Array<MarkdownTocItem>(), content.split(/\r\n?|\n/)]
  const blocks: SourceRow[] = tree.children.map((node, index) => {
    const [anchors, bounds] = [Array<string>(), sourceBounds(node, lines)]
    collectAnchors(node, anchors, headings)
    const len = getMarkdownPreviewTreeText(node).length
    const estimate = Math.min(1200, Math.max(40, Math.ceil(len / 90) * 24 + 32))
    const sourceColumn =
      node.type === 'element' && node.properties[icStruct] ? undefined : node.position?.start.column
    return { index, anchors, sourceColumn, estimate, ...bounds }
  })
  const document: PreviewSourceDocument = { blocks, toc: nestHeadings(headings) }
  return { tree, document }
}

const hasHtml = (node: MarkdownNodes): boolean =>
  node.type === 'html' || ('children' in node && node.children.some(hasHtml))

const expansion = unified().use(MARKDOWN_REHYPE_EXPANSION_PLUGINS)

export const markdownPreviewBlockHasMath = (node: Nodes): boolean =>
  (node.type === 'element' &&
    /(?:^|[, ])(?:language-math|math-inline|math-display)(?:$|[, ])/.test(
      node.properties.className?.toString() ?? ''
    )) ||
  ('children' in node && node.children.some(markdownPreviewBlockHasMath))

export function renderMarkdownPreviewBlock(
  node: RootContent,
  index: number
): MarkdownPreviewRenderedBlock {
  if (isMarkdownPreviewBlockTooLarge(node)) {
    return { index, tree: { type: 'root', children: [] }, oversized: true }
  }
  const sourceTree: Root = { type: 'root', children: [node] }
  const expanded = expansion.runSync(structuredClone(sourceTree))
  if (!isRoot<Root>(expanded)) {
    throw new Error('Invalid rendered preview block.')
  }
  const oversized = countMarkdownPreviewNodes(expanded, blkMax) > blkMax
  const fallback = oversized && !markdownPreviewBlockHasMath(node)
  const tree = fallback ? structuredClone(sourceTree) : expanded
  return { index, tree, oversized: !fallback && oversized }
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
  for (const b of document.blocks) {
    const { sourceLine: sl, sourceColumn: sc, sourceEndLine: el, index } = b
    if (sl === null || sl > end || (el ?? sl) < start) {
      continue
    }
    const spans: readonly PreviewSourceRange[] =
      b.sourceRanges ??
      (sc !== undefined
        ? [[sl, sc, el ?? sl, Infinity]]
        : (b.sourceSpans?.map(([f, t]): PreviewSourceRange => [f, 1, t, Infinity]) ?? []))
    for (const span of spans) {
      const line = Math.max(start, span[0])
      const worse = first && (line > first.line || (line === first.line && sc === undefined))
      if (!previewSourceRangeOverlaps(span, start, end, startCol, endCol) || worse) {
        continue
      }
      first = { line, index }
      if (line === start && sc !== undefined) {
        return first
      }
    }
  }
  return first
}

export const previewSourceRow = (document: PreviewSourceDocument, line: number) =>
  previewSourceOwner(document, line, line)?.index ?? -1

const isRoot = <T extends { type: 'root'; children: unknown[] }>(n: { type: string }): n is T =>
  n.type === 'root' && 'children' in n && Array.isArray(n.children)
