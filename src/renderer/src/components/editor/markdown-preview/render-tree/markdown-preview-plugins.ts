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
import { createNonSecureContextUuid } from '../../../../../../shared/identifiers/non-secure-context-uuid'
import { remarkGitHubCallouts } from '../../../../../../shared/markdown/remark-github-callouts'
import { remarkLineBreaks } from '../../../../../../shared/markdown/remark-line-breaks'
import { remarkAutolinkLiteralProseBoundary } from '@/lib/markdown/remark-autolink-literal-prose-boundary'
import { MARKDOWN_CODE_LANGUAGES } from '@/lib/markdown/markdown-code-languages'

// Authored ids are prefixed by the sanitizer; heading slugs are not.
export const MARKDOWN_PREVIEW_HTML_ID_PREFIX = 'user-content-'

const [tightKey, struct] = ['dataInlineChatTightSpan', 'data-inline-chat-structural-container']
const nonce = createNonSecureContextUuid().replaceAll('-', '')
const tightPat = new RegExp(`^${nonce}:(\\d+):(\\d+):(\\d+):(\\d+)$`)
type Attr = NonNullable<NonNullable<typeof defaultSchema.attributes>[string]>[number]
const allow = (t: string, ...e: Attr[]) => [t, [...(defaultSchema.attributes?.[t] ?? []), ...e]]
const langAttr: Attr = ['className', /^language-[\w-]+$/]
const tightAttr: Attr = [tightKey, tightPat]
const toggleAttr: Attr = ['dataOrcaToggle', ...[1, 2, 3, 4, 5].map((n) => `heading-${n}`)]
const sanitizeSchema = {
  ...defaultSchema,
  clobberPrefix: MARKDOWN_PREVIEW_HTML_ID_PREFIX,
  tagNames: [...(defaultSchema.tagNames ?? []), 'details', 'summary', 'kbd', 'sub', 'sup', 'ins'],
  protocols: {
    ...defaultSchema.protocols,
    // Why: keep file:// through sanitize so clicks open the target; attachment: is inert.
    href: [...(defaultSchema.protocols?.href ?? []), 'file'],
    src: [...(defaultSchema.protocols?.src ?? []), 'file', 'attachment']
  },
  attributes: {
    ...defaultSchema.attributes,
    ...Object.fromEntries([
      ...'*,id;h1,id;h2,id;h3,id;h4,id;h5,id;h6,id;a,href,title;td,align;th,align;img,src,alt,title,width,height;input,type,checked,disabled'
        .split(';')
        .map((s) => allow(s.split(',')[0], ...s.split(',').slice(1))),
      allow('blockquote', GITHUB_CALLOUT_SANITIZE_ATTRIBUTE),
      allow('code', ['className', /^language-[\w-]+$/, 'math-inline', 'math-display']),
      allow('div', langAttr, 'align'),
      allow('details', 'open', ['className', 'orca-details'], toggleAttr),
      allow('li', tightAttr),
      allow('pre', langAttr),
      allow('span', ['className', /^hljs(?:-[\w-]+)?$/], tightAttr)
    ])
  }
}

type MarkdownPluginList = NonNullable<ReactMarkdownOptions['remarkPlugins']>
type Pos = NonNullable<Element['position']>
type Point = Pos['start']

const blocks = new Set('p,pre,table,blockquote,li,ul,ol,h1,h2,h3,h4,h5,h6'.split(','))
const [raws, voids] = [new Set(['div', 'section', 'details']), new Set(['img', 'hr', 'input'])]
const listMarker = /^(?:[-*+]|\d{1,9}[.)])[ \t]+/
const pfx = /^(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t])))*/
const specialCode = /^(?:language-(?:math|mermaid|carousel)|math-display)$/
const pt = (line: number, column: number) => ({ line, column })
const cmp = (a: Point, b: Point) => a.line - b.line || a.column - b.column
const pick = (a: Point, b: Point, s: number) => (cmp(a, b) * s <= 0 ? a : b)
const join = (a?: Pos, b?: Pos): Pos | undefined =>
  !a || !b ? (a ?? b) : { start: pick(a.start, b.start, 1), end: pick(a.end, b.end, -1) }
const joinAll = <T>(ns: T[], f: (x: T) => Pos | undefined) =>
  ns.reduce<Pos | undefined>((a, x) => join(a, f(x)), undefined)
const splitLines = (v: unknown) => (typeof v === 'string' ? v : '').split(/\r\n?|\n/)
const trimRange = (a: string[]) => [a.findIndex((x) => x.trim()), a.findLastIndex((x) => x.trim())]
const fmt = ({ start: s, end: e }: Pos) => `${nonce}:${s.line}:${s.column}:${e.line}:${e.column}`
const qDepth = (ls: readonly string[], p: Point) =>
  (pfx.exec((ls[p.line - 1] ?? '').slice(0, p.column - 1))?.[0].match(/>/g) ?? []).length
const col0 = (l: string, q: number) => new RegExp(`^(?:[ \\t]*>){0,${q}}[ \\t]*`).exec(l)![0].length

function takeTightSpan(node: Element): Pos | undefined {
  const raw = node.properties[tightKey]
  delete node.properties[tightKey]
  const m = typeof raw === 'string' ? tightPat.exec(raw) : null
  const [s, e, b] = m ? [pt(+m[1], +m[2]), pt(+m[3], +m[4]), node.position] : []
  const ok = !!s && !!e && cmp(s, e) <= 0 && (!b || (cmp(s, b.start) >= 0 && cmp(e, b.end) <= 0))
  return ok ? { start: s, end: e } : undefined
}

function mdastSpan(n: MarkdownNode, ls: readonly string[]): Pos | undefined {
  if (n.type === 'html' || n.type === 'break') {
    return undefined
  }
  if (n.type === 'text' || !('children' in n) || n.type === 'link' || n.type === 'linkReference') {
    return n.type === 'text' ? n.position && txtPos(n.value, n.position, ls) : n.position
  }
  const s = joinAll(n.children, (c) => mdastSpan(c, ls))
  return s && (n.type === 'paragraph' ? s : (n.position ?? s))
}

function remarkPreserveTightRuns() {
  function visit(node: MarkdownNode, ls: readonly string[]) {
    if (node.type === 'list' && !node.spread && !node.children.some((i) => i.spread)) {
      for (const it of node.children) {
        for (const c of it.children.filter((x) => x.type === 'paragraph')) {
          const span = mdastSpan(c, ls)
          const wrap = it.children.length > 1 || c.position?.start.line !== it.position?.end.line
          const t = wrap ? c : span ? it : null
          if (t) {
            const d = t.data
            const hp = span ? { ...d?.hProperties, [tightKey]: fmt(span) } : d?.hProperties
            t.data = { ...d, ...(wrap && { hName: 'span' }), ...(hp && { hProperties: hp }) }
          }
        }
      }
    }
    if ('children' in node) {
      node.children.forEach((c) => visit(c, ls))
    }
  }
  return (tree: MarkdownNode, file: { value: unknown }) => visit(tree, splitLines(file.value))
}

const isBlock = (n: ElementContent): n is Element =>
  n.type === 'element' &&
  (blocks.has(n.tagName) ||
    typeof n.properties['data-source-line'] === 'number' ||
    !!n.properties[struct])
const isTaskCheckbox = (n: ElementContent | undefined) =>
  n?.type === 'element' && n.tagName === 'input' && n.properties.type === 'checkbox'
const bounds = ({ start: s, end: e }: Pos, src?: boolean) => ({
  'data-inline-chat-source-line': s.line,
  'data-inline-chat-source-end-line': e.line,
  'data-inline-chat-start-col': s.column,
  'data-inline-chat-end-col': e.column,
  ...(src && { 'data-source-line': s.line, 'data-source-end-line': e.line })
})
const wrapEl = (tagName: string, position: Pos, children: ElementContent[]): Element => ({
  type: 'element',
  tagName,
  position,
  properties: bounds(position, true),
  children
})
const hasText = (n: ElementContent): boolean =>
  n.type === 'text'
    ? !!n.value.trim()
    : n.type === 'element' && (voids.has(n.tagName) || n.children.some(hasText))
const hasRaw = (c: ElementContent) => c.type === 'text' && !c.position && !!c.value.trim()

function txtPos(text: string, pos: Pos, ls: readonly string[]) {
  const parts = text.split(/\r\n?|\n/)
  const [f, l] = trimRange(parts)
  if (f === -1 || pos.start.line + l > pos.end.line) {
    return f === -1 ? undefined : pos
  }
  const [sLine, eLine] = [pos.start.line + f, pos.start.line + l]
  const [fLine, lLine, p0, p1] = [ls[sLine - 1] ?? '', ls[eLine - 1] ?? '', parts[f], parts[l]]
  const q = f || l < parts.length - 1 ? qDepth(ls, pos.start) : 0
  const sCol = f ? col0(fLine, q) + 1 : pos.start.column + p0.length - p0.trimStart().length
  const same = sLine === eLine
  const lim = eLine === pos.end.line ? Math.max(0, pos.end.column - 1) : lLine.length
  const end =
    l === parts.length - 1
      ? Math.max(same ? sCol : 1, pos.end.column - (p1.length - p1.trimEnd().length))
      : Math.max(same ? sCol : col0(lLine, q) + 1, lLine.slice(0, lim).trimEnd().length + 1)
  return { start: pt(sLine, sCol), end: pt(eLine, end) }
}

function uncommentedSpan(s: Point, e: Point, ls: readonly string[], isLi: boolean) {
  const [q, re] = [qDepth(ls, s), isLi ? listMarker : /^[ \t>]+/]
  const clean = ls
    .slice(s.line - 1, e.line)
    .map((r, k) => {
      const i = k ? col0(r, q) : s.column - 1 + (re.exec(r.slice(s.column - 1))?.[0].length ?? 0)
      const lim = s.line + k === e.line ? Math.min(r.length, e.column - 1) : r.length
      return ' '.repeat(i) + r.slice(i, lim)
    })
    .join('\n')
    .replace(/<!--(?:>|->|[\s\S]*?(?:-->|$))/g, (m) => m.replace(/[^\n]/g, ' '))
    .split('\n')
  const [f, l] = trimRange(clean)
  const [a, b] = f === -1 ? [] : [clean[f], clean[l]]
  const [sc, ec] = a && b ? [a.length - a.trimStart().length + 1, b.trimEnd().length + 1] : [0, 0]
  return sc ? { start: pt(s.line + f, sc), end: pt(s.line + l, ec) } : undefined
}

function visiblePos(c: ElementContent, ls: readonly string[]): Pos | undefined {
  const pos = c.type === 'element' ? c.position : undefined
  if (c.type !== 'element' || voids.has(c.tagName)) {
    return c.type === 'text' ? c.position && txtPos(c.value, c.position, ls) : pos
  }
  const [tight, vis] = [takeTightSpan(c), hasText(c)]
  const span = joinAll(c.children, (n) => visiblePos(n, ls))
  return tight && vis ? join(span, tight) : (span ?? (vis ? pos : undefined))
}

function taskMarker(node: Element, ls: readonly string[]) {
  const s = node.tagName === 'li' ? node.position?.start : undefined
  const slice = s ? (ls[s.line - 1]?.slice(s.column - 1) ?? '') : ''
  const pre = listMarker.exec(slice)?.[0]
  const col = s && pre && /^\[[ xX]\]/.test(slice.slice(pre.length)) ? s.column + pre.length : 0
  return col && s ? { start: pt(s.line, col), end: pt(s.line, col + 3) } : undefined
}

function scopeContainer(node: Element, ls: readonly string[]) {
  const out: ElementContent[] = []
  let [run, span]: [ElementContent[], Pos | undefined] = [[], undefined]
  const [marker, tight] = [taskMarker(node, ls), takeTightSpan(node)]
  const [isLi, np] = [node.tagName === 'li', node.position]
  const flush = () => (
    out.push(...(span ? [wrapEl('span', span, run)] : run)),
    ([run, span] = [[], undefined])
  )
  const rawSpan = (end: Point) => (np ? uncommentedSpan(np.start, end, ls, isLi) : undefined)
  for (const child of node.children) {
    const leading = !out.length && !span ? marker : undefined
    if (isBlock(child)) {
      if (leading && child.tagName === 'p' && isTaskCheckbox(child.children[0])) {
        const b = { start: leading.start, end: child.position?.end ?? leading.end }
        Object.assign(child.properties, bounds(b, !child.position))
      } else if (!out.length && !span && isLi && np && child.position && run.some(hasRaw)) {
        const prev = child.position.start.line - 1
        span = prev >= np.start.line ? rawSpan(pt(prev, (ls[prev - 1]?.length ?? 0) + 1)) : span
      }
      flush()
      out.push(child)
      continue
    }
    const pos = leading && isTaskCheckbox(child) ? leading : visiblePos(child, ls)
    if (pos) {
      if (span && pos.start.line > span.end.line + 1) {
        flush()
      }
      span = join(span, pos)
    }
    run.push(child)
  }
  const [raw, vis] = [raws.has(node.tagName), run.some(hasText)]
  span = !out.length && tight && vis ? join(span, tight) : span
  const rawOk = !out.length && !tight && vis && !!np && (isLi || node.tagName === 'blockquote')
  span = rawOk && (!span || run.some(hasRaw)) ? join(span, rawSpan(np.end)) : span
  if (!out.length && ((raw && np && span) || (isLi && (span || vis)))) {
    Object.assign(node.properties, span ? bounds(span, raw) : {})
    return
  }
  flush()
  node.children = out
  node.properties[struct] = 'true'
}

function rehypePreviewSourceScopes() {
  const clearTight = (ns: Root['children']) =>
    ns.forEach((c) => c.type === 'element' && delete c.properties[tightKey])
  function visit(parent: Root | Element, ls: readonly string[]) {
    parent.children.forEach((node, index) => {
      if (node.type !== 'element') {
        return
      }
      visit(node, ls)
      const { tagName: tag, position: pos, children: ch } = node
      if (pos && isBlock(node)) {
        Object.assign(node.properties, bounds(pos))
      }
      const rawOk =
        raws.has(tag) &&
        !!pos &&
        (parent.type !== 'root' ||
          (tag !== 'details' && !(ch.some(isBlock) && ch.some((c) => !isBlock(c) && hasText(c)))))
      if (['li', 'blockquote', 'ul', 'ol'].includes(tag) || rawOk) {
        scopeContainer(node, ls)
      }
      clearTight(ch)
      if (pos && (tag === 'summary' || tag === 'hr')) {
        Object.assign(node.properties, bounds(pos, true))
      } else if (pos && tag === 'pre') {
        const code = ch.find((c) => c.type === 'element' && c.tagName === 'code')
        const cls = code?.type === 'element' ? code.properties.className : null
        if (Array.isArray(cls) && cls.some((n) => specialCode.test(String(n)))) {
          parent.children[index] = wrapEl('div', pos, [node])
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
  [rehypeSanitize, sanitizeSchema],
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
