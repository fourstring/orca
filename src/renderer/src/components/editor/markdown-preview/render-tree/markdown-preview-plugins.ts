import type { Options as ReactMarkdownOptions } from 'react-markdown'
import type { Element, ElementContent, Root } from 'hast'
import type { Nodes as MarkdownNode } from 'mdast'
import rehypeHighlight from 'rehype-highlight'
import rehypeKatex from 'rehype-katex'
import rehypeRaw from 'rehype-raw'
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize'
import rehypeSlug from 'rehype-slug'
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly'
import remarkFrontmatter from 'remark-frontmatter'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import { remarkMarkdownDocLinks } from '../../markdown/documents/markdown-doc-links'
import { GITHUB_CALLOUT_SANITIZE_ATTRIBUTE } from '../../../../../../shared/github/markdown/github-callouts'
import { remarkGitHubCallouts } from '../../../../../../shared/markdown/remark-github-callouts'
import { remarkLineBreaks } from '../../../../../../shared/markdown/remark-line-breaks'
import { remarkAutolinkLiteralProseBoundary } from '@/lib/markdown/remark-autolink-literal-prose-boundary'
import { MARKDOWN_CODE_LANGUAGES } from '@/lib/markdown/markdown-code-languages'

// Authored ids are prefixed by the sanitizer; heading slugs are not.
export const MARKDOWN_PREVIEW_HTML_ID_PREFIX = 'user-content-'

const tightSpanAttribute = 'dataInlineChatTightSpan'
const tightSpanPattern = /^(\d+):(\d+):(\d+):(\d+)$/
type Attr = NonNullable<NonNullable<typeof defaultSchema.attributes>[string]>[number]
const allow = (t: string, ...e: Attr[]) => [...(defaultSchema.attributes?.[t] ?? []), ...e]
const langAttr: Attr = ['className', /^language-[\w-]+$/]
const tightAttr: Attr = [tightSpanAttribute, tightSpanPattern]
const toggleAttr: Attr = ['dataOrcaToggle', ...[1, 2, 3, 4, 5].map((n) => `heading-${n}`)]
const simpleAttrs = Object.fromEntries([
  ...[1, 2, 3, 4, 5, 6].map((n) => [`h${n}`, allow(`h${n}`, 'id')]),
  ['td', allow('td', 'align')],
  ['th', allow('th', 'align')]
])

const markdownPreviewSanitizeSchema = {
  ...defaultSchema,
  clobberPrefix: MARKDOWN_PREVIEW_HTML_ID_PREFIX,
  tagNames: [...(defaultSchema.tagNames ?? []), 'details', 'summary', 'kbd', 'sub', 'sup', 'ins'],
  protocols: {
    ...defaultSchema.protocols,
    // Why: keep file:// through sanitize so the click handler can open the target.
    href: [...(defaultSchema.protocols?.href ?? []), 'file'],
    // attachment: is inert in a browser; notebook cells map it to the cell's own image data.
    src: [...(defaultSchema.protocols?.src ?? []), 'file', 'attachment']
  },
  attributes: {
    ...defaultSchema.attributes,
    ...simpleAttrs,
    '*': allow('*', 'id'),
    a: allow('a', 'href', 'title'),
    blockquote: allow('blockquote', GITHUB_CALLOUT_SANITIZE_ATTRIBUTE),
    code: allow('code', ['className', /^language-[\w-]+$/, 'math-inline', 'math-display']),
    div: allow('div', langAttr, 'align'),
    details: allow('details', 'open', ['className', 'orca-details'], toggleAttr),
    img: allow('img', 'src', 'alt', 'title', 'width', 'height'),
    input: allow('input', 'type', 'checked', 'disabled'),
    li: allow('li', tightAttr),
    pre: allow('pre', langAttr),
    span: allow('span', ['className', /^hljs(?:-[\w-]+)?$/], tightAttr)
  }
}

type MarkdownPluginList = NonNullable<ReactMarkdownOptions['remarkPlugins']>
type Position = NonNullable<Element['position']>
type Point = Position['start']

const sourceBlocks = new Set(['p', 'pre', 'table', 'blockquote', 'li', 'ul', 'ol'])
const rawBlocks = new Set(['div', 'section', 'details'])
const voidMedia = new Set(['img', 'hr', 'input'])
const specialCode = /^(?:language-(?:math|mermaid|carousel)|math-display)$/
const structuralContainer = 'data-inline-chat-structural-container'
const pt = (line: number, column: number) => ({ line, column })
const cmp = (a: Point, b: Point) => a.line - b.line || a.column - b.column
const pick = (a: Point, b: Point, s: number) => (cmp(a, b) * s <= 0 ? a : b)
const mergeSpan = (a?: Position, b?: Position): Position | undefined =>
  !a || !b ? (a ?? b) : { start: pick(a.start, b.start, 1), end: pick(a.end, b.end, -1) }
const splitLines = (v: unknown) => (typeof v === 'string' ? v : '').split(/\r\n?|\n/)
const formatSpan = ({ start: s, end: e }: Position) => `${s.line}:${s.column}:${e.line}:${e.column}`

function takeTightSpan(node: Element): Position | undefined {
  const raw = node.properties[tightSpanAttribute]
  delete node.properties[tightSpanAttribute]
  const m = typeof raw === 'string' ? tightSpanPattern.exec(raw) : null
  const [start, end] = m ? [pt(+m[1], +m[2]), pt(+m[3], +m[4])] : []
  const b = node.position
  const inRange = !b || (!!start && !!end && cmp(start, b.start) >= 0 && cmp(end, b.end) <= 0)
  return start && end && cmp(start, end) <= 0 && inRange ? { start, end } : undefined
}

function mdastPhrasingSpan(n: MarkdownNode, lines: readonly string[]): Position | undefined {
  if (n.type === 'html' || n.type === 'break') {
    return undefined
  }
  if (n.type === 'text') {
    return n.position ? textPosition(n.value, n.position, lines) : undefined
  }
  if (!('children' in n) || n.type === 'link' || n.type === 'linkReference') {
    return n.position
  }
  const span = n.children.reduce<Position | undefined>(
    (acc, child) => mergeSpan(acc, mdastPhrasingSpan(child, lines)),
    undefined
  )
  return span ? (n.type === 'paragraph' ? span : (n.position ?? span)) : undefined
}

function remarkPreserveTightRuns() {
  function visit(node: MarkdownNode, lines: readonly string[]) {
    if (node.type === 'list' && !node.spread && !node.children.some((item) => item.spread)) {
      for (const item of node.children) {
        for (const c of item.children.filter((x) => x.type === 'paragraph')) {
          const span = mdastPhrasingSpan(c, lines)
          const wrap =
            item.children.length > 1 || c.position?.start.line !== item.position?.end.line
          const target = wrap ? c : span ? item : null
          if (target) {
            const hProperties = span
              ? { ...target.data?.hProperties, [tightSpanAttribute]: formatSpan(span) }
              : target.data?.hProperties
            target.data = {
              ...target.data,
              ...(wrap ? { hName: 'span' } : {}),
              ...(hProperties && { hProperties })
            }
          }
        }
      }
    }
    if ('children' in node) {
      node.children.forEach((child) => visit(child, lines))
    }
  }
  return (tree: MarkdownNode, file: { value: unknown }) => visit(tree, splitLines(file.value))
}

const isSourceBlock = (n: Element) =>
  sourceBlocks.has(n.tagName) ||
  /^h[1-6]$/.test(n.tagName) ||
  typeof n.properties['data-source-line'] === 'number' ||
  !!n.properties[structuralContainer]
const isBlock = (n: ElementContent): n is Element => n.type === 'element' && isSourceBlock(n)
const isTaskCheckbox = (n: ElementContent | undefined) =>
  n?.type === 'element' && n.tagName === 'input' && n.properties.type === 'checkbox'
const bounds = ({ start: s, end: e }: Position, source?: boolean) => ({
  'data-inline-chat-source-line': s.line,
  'data-inline-chat-source-end-line': e.line,
  'data-inline-chat-start-col': s.column,
  'data-inline-chat-end-col': e.column,
  ...(source ? { 'data-source-line': s.line, 'data-source-end-line': e.line } : {})
})
const wrapEl = (tagName: string, p: Position, children: ElementContent[]): Element => ({
  type: 'element',
  tagName,
  position: p,
  properties: bounds(p, true),
  children
})
const hasText = (n: ElementContent): boolean =>
  n.type === 'text'
    ? n.value.trim().length > 0
    : n.type === 'element' && (voidMedia.has(n.tagName) || n.children.some(hasText))

function textPosition(text: string, pos: Position, lines: readonly string[]) {
  const parts = text.split(/\r\n?|\n/)
  const [first, last] = [parts.findIndex((l) => l.trim()), parts.findLastIndex((l) => l.trim())]
  if (first === -1) {
    return undefined
  }
  const [startLine, endLine] = [pos.start.line + first, pos.start.line + last]
  const [head, tail] = [parts[first].trim(), parts[last].trimEnd()]
  const lead = parts[first].length - parts[first].trimStart().length
  const [firstLine, lastLine] = [lines[startLine - 1] ?? '', lines[endLine - 1] ?? '']
  const startHit = firstLine.indexOf(head, first ? 0 : Math.max(0, pos.start.column + lead - 1))
  const startCol = startHit !== -1 ? startHit + 1 : first ? 1 : pos.start.column + lead
  const [endText, same] = [tail.trimStart(), startLine === endLine]
  const endHit = lastLine.indexOf(endText, same ? Math.max(0, startCol - 1) : 0)
  const fallback =
    last === parts.length - 1
      ? Math.max(same ? startCol : 1, pos.end.column - (parts[last].length - tail.length))
      : (lastLine.length || (same ? startCol + endText.length - 1 : endText.length)) + 1
  const endCol = endHit !== -1 ? endHit + endText.length + 1 : fallback
  return { start: { line: startLine, column: startCol }, end: { line: endLine, column: endCol } }
}

function visiblePosition(child: ElementContent, lines: readonly string[]): Position | undefined {
  if (child.type === 'text') {
    return child.position ? textPosition(child.value, child.position, lines) : undefined
  }
  if (child.type !== 'element' || voidMedia.has(child.tagName)) {
    return child.type === 'element' ? child.position : undefined
  }
  const [tight, visible] = [takeTightSpan(child), hasText(child)]
  const span = child.children.reduce<Position | undefined>(
    (acc, nested) => mergeSpan(acc, visiblePosition(nested, lines)),
    undefined
  )
  return tight && visible
    ? mergeSpan(span, tight)
    : (span ?? (visible ? child.position : undefined))
}

function taskMarker(node: Element, lines: readonly string[]) {
  const s = node.position?.start
  const slice = s ? (lines[s.line - 1]?.slice(s.column - 1) ?? '') : ''
  const pre = node.tagName === 'li' && /^(?:[-*+]|\d{1,9}[.)])[ \t]+(?=\[[ xX]\])/.exec(slice)?.[0]
  const col = s && pre ? s.column + pre.length : 0
  return col && s ? { start: pt(s.line, col), end: pt(s.line, col + 3) } : undefined
}

function scopeContainer(node: Element, lines: readonly string[]) {
  const children: ElementContent[] = []
  let run: ElementContent[] = []
  let span: Position | undefined
  const [marker, tightSpan] = [taskMarker(node, lines), takeTightSpan(node)]
  const flush = () => {
    children.push(...(span ? [wrapEl('span', span, run)] : run))
    ;[run, span] = [[], undefined]
  }
  for (const child of node.children) {
    const leading = !children.length && !span ? marker : undefined
    if (isBlock(child)) {
      if (leading && child.tagName === 'p' && isTaskCheckbox(child.children[0])) {
        const b = { start: leading.start, end: child.position?.end ?? leading.end }
        Object.assign(child.properties, bounds(b, !child.position))
      }
      flush()
      children.push(child)
      continue
    }
    const pos = leading && isTaskCheckbox(child) ? leading : visiblePosition(child, lines)
    if (pos) {
      if (span && pos.start.line > span.end.line + 1) {
        flush()
      }
      span = mergeSpan(span, pos)
    }
    run.push(child)
  }
  const [raw, visible] = [rawBlocks.has(node.tagName), run.some(hasText)]
  span = !children.length && tightSpan && visible ? mergeSpan(span, tightSpan) : span
  const leaf = (raw && node.position && span) || (node.tagName === 'li' && (span || visible))
  if (!children.length && leaf) {
    Object.assign(node.properties, span ? bounds(span, raw) : {})
    return
  }
  flush()
  node.children = children
  node.properties[structuralContainer] = 'true'
}

function rehypePreviewSourceScopes() {
  const clearTight = (ns: Root['children']) =>
    ns.forEach((c) => c.type === 'element' && delete c.properties[tightSpanAttribute])
  function visit(parent: Root | Element, lines: readonly string[]) {
    parent.children.forEach((node, index) => {
      if (node.type !== 'element') {
        return
      }
      visit(node, lines)
      const { tagName, position } = node
      if (position && isSourceBlock(node)) {
        Object.assign(node.properties, bounds(position))
      }
      const scopedRaw =
        rawBlocks.has(tagName) &&
        !!position &&
        (parent.type !== 'root' ||
          (tagName !== 'details' &&
            (!node.children.some(isBlock) ||
              !node.children.some((c) => !isBlock(c) && hasText(c)))))
      if (['li', 'blockquote', 'ul', 'ol'].includes(tagName) || scopedRaw) {
        scopeContainer(node, lines)
      }
      clearTight(node.children)
      if (position && (tagName === 'summary' || tagName === 'hr')) {
        Object.assign(node.properties, bounds(position, true))
      } else if (position && tagName === 'pre') {
        const code = node.children.find((c) => c.type === 'element' && c.tagName === 'code')
        const cls = code?.type === 'element' ? code.properties.className : null
        if (Array.isArray(cls) && cls.some((name) => specialCode.test(String(name)))) {
          parent.children[index] = wrapEl('div', position, [node])
        }
      }
    })
  }
  return (tree: Root, file: { value: unknown; data: Record<string, unknown> }) => {
    visit(tree, splitLines(file.data.markdownSource ?? file.value))
    clearTight(tree.children)
  }
}

export const MARKDOWN_REMARK_PLUGINS: MarkdownPluginList = [
  remarkGfm,
  remarkPreserveTightRuns,
  remarkAutolinkLiteralProseBoundary,
  remarkCjkFriendly,
  remarkGitHubCallouts,
  remarkLineBreaks,
  remarkFrontmatter,
  remarkMath,
  remarkMarkdownDocLinks
]
export const MARKDOWN_REHYPE_NORMALIZATION_PLUGINS: MarkdownPluginList = [
  [rehypeSanitize, markdownPreviewSanitizeSchema],
  rehypePreviewSourceScopes,
  rehypeSlug
]
export const MARKDOWN_REHYPE_EXPANSION_PLUGINS: MarkdownPluginList = [
  [rehypeHighlight, { languages: MARKDOWN_CODE_LANGUAGES, plainText: ['carousel'] }],
  rehypeKatex
]

// Sanitize raw HTML before math and syntax expansion.
export const MARKDOWN_REHYPE_PLUGINS: MarkdownPluginList = [
  rehypeRaw,
  ...MARKDOWN_REHYPE_NORMALIZATION_PLUGINS,
  ...MARKDOWN_REHYPE_EXPANSION_PLUGINS
]
