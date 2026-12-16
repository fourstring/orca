import type { Options as ReactMarkdownOptions } from 'react-markdown'
import type { Element, ElementContent as EC, Root, RootContent as RC } from 'hast'
import type { Nodes as MD } from 'mdast'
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
const [nonce, fnBr] = [createNonSecureContextUuid().replaceAll('-', ''), 'dataFootnoteBackref']
const tightPat = new RegExp(`^${nonce}:(\\d+):(\\d+):(\\d+):(\\d+)$`)
type Attr = NonNullable<NonNullable<typeof defaultSchema.attributes>[string]>[number]
const { attributes: da, protocols: dp, tagNames: dt } = defaultSchema
const allow = (t: string, ...e: Attr[]) => [t, [...(da?.[t] ?? []), ...e]]
const la: Attr = ['className', /^language-[\w-]+$/]
const ta: Attr = [tightKey, tightPat]
const tg: Attr = ['dataOrcaToggle', ...[1, 2, 3, 4, 5].map((n) => `heading-${n}`)]
const ap = (k: 'href' | 'src', ...v: string[]) => [...(dp?.[k] ?? []), ...v]
const baseAttrs =
  '*,id;h1,id;h2,id;h3,id;h4,id;h5,id;h6,id;a,href,title;td,align;th,align;img,src,alt,title,width,height;input,type,checked,disabled'
const sanitizeSchema = {
  ...defaultSchema,
  clobberPrefix: MARKDOWN_PREVIEW_HTML_ID_PREFIX,
  tagNames: [...(dt ?? []), 'details', 'summary', 'kbd', 'sub', 'sup', 'ins'],
  // Why: keep file:// through sanitize so clicks open the target; attachment: is inert.
  protocols: { ...dp, href: ap('href', 'file'), src: ap('src', 'file', 'attachment') },
  attributes: Object.fromEntries([
    ...Object.entries(da ?? {}),
    ...baseAttrs.split(';').map((s) => allow(s.split(',')[0], ...s.split(',').slice(1))),
    allow('blockquote', GITHUB_CALLOUT_SANITIZE_ATTRIBUTE),
    allow('code', ['className', /^language-[\w-]+$/, 'math-inline', 'math-display']),
    allow('details', 'open', ['className', 'orca-details'], tg),
    allow('div', la, 'align'),
    allow('li', ta),
    allow('pre', la),
    allow('span', ['className', /^hljs(?:-[\w-]+)?$/], ta)
  ])
}

type Plugins = NonNullable<ReactMarkdownOptions['remarkPlugins']>
type Pos = NonNullable<Element['position']>
type Point = Pos['start']
type RP = { start?: Partial<Point>; end?: Partial<Point> }
type RN0 = { type: string; tagName?: string; value?: unknown; position?: RP; children?: RN[] }
type RN = RN0 & { properties?: object }

const blocks = new Set('p,pre,table,blockquote,li,ul,ol,h1,h2,h3,h4,h5,h6'.split(','))
const [raws, voids] = [new Set(['div', 'section', 'details']), new Set(['img', 'hr', 'input'])]
const [noRun, runRaw] = [new Set([...blocks, ...raws, ...voids, 'br']), rehypeRaw()]
const isRun = (x: RN) =>
  !x.position &&
  (x.type === 'text'
    ? typeof x.value === 'string' && !x.value.includes('\n')
    : x.type === 'element' && !noRun.has(x.tagName!) && !(x.properties && fnBr in x.properties))
const [rawCmts, noNest] = [new WeakMap<object, Pos[]>(), /^(?:d[dt]|t(?:head|body|foot|[drh]))$/]
const [ic, taskPre] = ['data-inline-chat-', /^((?:[-*+]|\d{1,9}[.)])[ \t]+)\[[ xX]\]/]
const pfx = /^(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t])))*/
const rawTag = /^<(?:table|p|pre|h[1-6]|summary)(?:[\s/>]|$)/i
const specialCode = /^(?:language-(?:math|carousel)|math-display)$|language-mermaid/i
const icKeys = 'source-line,source-end-line,start-col,end-col'.split(',').map((k) => ic + k)
const pt = (line: number, column: number, offset?: number) => ({ line, column, offset })
const cmp = (a: Point, b: Point) => a.line - b.line || a.column - b.column
const pick = (a: Point, b: Point, s: number) => (cmp(a, b) * s <= 0 ? a : b)
const join = (a?: Pos, b?: Pos): Pos | undefined =>
  !a || !b ? (a ?? b) : { start: pick(a.start, b.start, 1), end: pick(a.end, b.end, -1) }
const joinAll = <T>(ns: T[], f: (x: T) => Pos | undefined) =>
  ns.reduce<Pos | undefined>((a, x) => join(a, f(x)), undefined)
const splitLines = (v: unknown) => (typeof v === 'string' ? v : '').split(/\r\n?|\n/)
const hasPt = (p?: Partial<Point>): p is Point => typeof p?.line === 'number' && !!p.column
const fmtPos = ({ start: s, end: e }: Pos) => `${s.line}:${s.column}:${e.line}:${e.column}`
const qd = (l: string, c: number) => (pfx.exec(l.slice(0, c - 1))![0].match(/>/g) ?? []).length
const col0 = (l: string, q: number) => new RegExp(`^(?:[ \\t]*>){0,${q}}[ \\t]*`).exec(l)![0].length

export const rehypeMarkdownPreviewRaw = () => (tree: Root, file: Parameters<typeof runRaw>[1]) => {
  const ls = splitLines(file.data.markdownSource ?? file.value)
  const [shifts, cs] = [new Map<number, [number, number]>(), Array<Pos>()]
  const scan = (n: RN) => {
    const p = n.position
    if (n.type === 'raw' && typeof n.value === 'string' && hasPt(p?.start) && hasPt(p.end)) {
      const [sl, el, ec] = [p.start.line, p.end.line, p.end.column]
      splitLines(n.value).forEach((row, k) => {
        const [line, last, doc] = [sl + k, sl + k === el, ls[sl + k - 1] ?? '']
        const d = (last ? doc.slice(0, ec - 1) : doc).length - row.length
        const ok = k && line <= el && (d > 0 || (d < 0 && (!last || ec > doc.length)))
        void (ok && shifts.set(line, [d, last ? row.length + 1 : Infinity]))
      })
    }
    let cur = n.type === 'element' && hasPt(p?.start) ? p.start : undefined
    const [ch, end, ok] = [n.children ?? [], p?.end, !/^(?:code|pre)?$/.test(n.tagName ?? '')]
    for (let i = 0; i < ch.length; i++) {
      const [c, prev, pe, l] = [ch[i], ch[i - 1], ch[i - 1]?.position?.end, cur?.line ?? 0]
      if (cur && hasPt(end) && ok && isRun(c)) {
        const j = (ch.findIndex((x, k) => k > i && !isRun(x)) + 1 || ch.length + 1) - 2
        const [row, nx] = [ls[l - 1] ?? '', ch[j + 1]?.position?.start]
        const r = hasPt(nx) && nx.line === l ? nx : pt(l, row.length + 1)
        const lim = pick(cur, pick(r, end, 1), -1)
        const el = ch.slice(i, j + 1).find((x) => x.type === 'element')
        const sl = el ? row.slice(cur.column - 1, lim.column - 1) : ''
        const s = pt(l, cur.column + sl.length - sl.trimStart().length, 0)
        const e = pt(l, lim.column - sl.length + sl.trimEnd().length, 0)
        const rp = el ? (sl.trim() ? { start: s, end: e } : undefined) : { start: cur, end: lim }
        void (rp && (el ? (el.position = rp) : (ch[i].position = ch[j].position = rp)))
        ;[cur, i] = [lim, j]
        continue
      }
      const br = prev?.tagName === 'br' && !prev.position && cur && hasPt(end)
      const nl = br ? Math.min(l + 1, end.line) : 0
      const b = br ? pt(nl, col0(ls[nl - 1] ?? '', qd(ls[l - 1] ?? '', cur!.column)) + 1) : pe
      const tp = c.type === 'text' && !c.position && (br || (c.value === '\n' && hasPt(pe)))
      void (tp && (c.position = { start: br ? cur : pe!, end: b! }))
      scan(((cur = hasPt(c.position?.end) ? c.position.end : cur), c))
    }
  }
  const eol = (l: number) => (ls[l - 1]?.length ?? 0) + 1
  const shift = (p?: Partial<Point>, e = hasPt(p) ? shifts.get(p.line) : undefined) =>
    e && hasPt(p) && p.column <= e[1]
      ? { ...p, column: Math.max(1, Math.min(eol(p.line), p.column + e[0])) }
      : p
  const fix = (n: RN, prev?: RN) => {
    const [p, pe] = [n.position, prev?.position?.end]
    const [s0, e] = p && shifts.size ? [shift(p.start), shift(p.end)] : [p?.start, p?.end]
    const s = !hasPt(s0) && hasPt(e) && hasPt(pe) && cmp(pe, e) <= 0 ? { ...pe } : s0
    n.position = p ? { start: s, end: e } : p
    void (n.type === 'comment' && hasPt(s) && hasPt(e) && cs.push({ start: s, end: e }))
    n.children?.forEach((c, i, ch) => fix(c, ch[i - 1]))
  }
  const out = (scan(tree), runRaw(tree, file))
  return (fix(out), rawCmts.set(file.data, cs), out)
}

function txtPos(text: string, pos: Pos, ls: readonly string[]) {
  const parts = splitLines(text)
  const [f, l] = [parts.findIndex((x) => x.trim()), parts.findLastIndex((x) => x.trim())]
  if (f === -1 || pos.start.line + l > pos.end.line) {
    return f === -1 ? undefined : pos
  }
  const [sLine, eLine, same] = [pos.start.line + f, pos.start.line + l, f === l]
  const [fLine, lLine, p0, p1] = [ls[sLine - 1] ?? '', ls[eLine - 1] ?? '', parts[f], parts[l]]
  const q = f || l < parts.length - 1 ? qd(ls[pos.start.line - 1] ?? '', pos.start.column) : 0
  const sCol = f ? col0(fLine, q) + 1 : pos.start.column + p0.length - p0.trimStart().length
  const lim = eLine === pos.end.line ? Math.max(0, pos.end.column - 1) : lLine.length
  const end =
    l === parts.length - 1
      ? Math.max(same ? sCol : 1, pos.end.column - (p1.length - p1.trimEnd().length))
      : Math.max(same ? sCol : col0(lLine, q) + 1, lLine.slice(0, lim).trimEnd().length + 1)
  return { start: pt(sLine, sCol), end: pt(eLine, end) }
}

function mdastSpan(n: MD, ls: readonly string[]): Pos | undefined {
  if (!('children' in n) || n.type === 'link' || n.type === 'linkReference') {
    const p = n.type === 'html' || n.type === 'break' ? undefined : n.position
    return n.type === 'text' ? p && txtPos(n.value, p, ls) : p
  }
  const s = joinAll(n.children, (c) => mdastSpan(c, ls))
  return s && (n.type === 'paragraph' ? s : (n.position ?? s))
}

const markTight = (node: MD, ls: readonly string[]) => {
  const ok = node.type === 'list' && !node.spread && !node.children.some((i) => i.spread)
  const ps = ok ? node.children.flatMap((it) => it.children.map((c) => [it, c] as const)) : []
  for (const [it, c] of ps.filter(([, c]) => c.type === 'paragraph')) {
    const span = mdastSpan(c, ls)
    const w = it.children.length > 1 || c.position?.start.line !== it.position?.end.line
    const t = w ? c : span ? it : null
    const p = t && span && { ...t.data?.hProperties, [tightKey]: `${nonce}:${fmtPos(span)}` }
    const d = t && { ...t.data, ...(w && { hName: 'span' }), ...(p && { hProperties: p }) }
    void (t && d && (t.data = d))
  }
  ;('children' in node ? node.children : []).forEach((c) => markTight(c, ls))
}
const tightRuns = () => (t: MD, f: { value: unknown }) => markTight(t, splitLines(f.value))

const isBlock = (n: EC) =>
  n.type === 'element' &&
  (blocks.has(n.tagName) || !!n.properties['data-source-line'] || !!n.properties[struct])
const nonVoid = (n: EC): n is Element => n.type === 'element' && !voids.has(n.tagName)
const isCb = (n?: EC) => n?.type === 'element' && n.properties.type === 'checkbox'
const hasText = (n: EC): boolean =>
  n.type === 'text'
    ? !!n.value.trim()
    : n.type === 'element' && (voids.has(n.tagName) || n.children.some(hasText))

function takeTightSpan(node: Element, b = node.position): Pos | undefined {
  const [raw] = [node.properties[tightKey], delete node.properties[tightKey]]
  const m = typeof raw === 'string' ? tightPat.exec(raw) : null
  const [s, e] = m ? [pt(+m[1], +m[2]), pt(+m[3], +m[4])] : []
  const ok = !!s && !!e && cmp(s, e) <= 0 && (!b || (cmp(s, b.start) >= 0 && cmp(e, b.end) <= 0))
  return ok ? { start: s, end: e } : undefined
}

const unmark = (n: RC[]) => n.forEach((c) => c.type === 'element' && delete c.properties[tightKey])
const rehypePreviewSourceScopes = () => (tree: Root, file: Parameters<typeof runRaw>[1]) => {
  const ls = splitLines(file.data.markdownSource ?? file.value)
  const [cs, stamped] = [rawCmts.get(file.data) ?? [], new WeakMap<EC, Pos[]>()]
  const at = (p?: Point) => (p ? (ls[p.line - 1] ?? '').slice(p.column - 1) : '')
  const md = (c: EC) => nonVoid(c) && c.tagName === 'a' && at(c.position?.start)[0] === '['
  const bounds = ({ start: s, end: e }: Pos, src?: boolean, ex: readonly Pos[] = []) => {
    const cmt = [...cs, ...ex].filter((c) => cmp(c.start, e) < 0 && cmp(c.end, s) > 0)
    return {
      ...Object.fromEntries(icKeys.map((k, i) => [k, [s.line, e.line, s.column, e.column][i]])),
      ...(src && { 'data-source-line': s.line, 'data-source-end-line': e.line }),
      ...(cmt.length && { [`${ic}comments`]: cmt.map(fmtPos).join(',') })
    }
  }
  const stamp = (e: Element, p: Pos, s?: boolean, r?: Pos[]) =>
    Object.assign((stamped.set(e, r ?? [p]), e.properties), bounds(p, s, r && gaps(p, r))) && e
  const wrapEl = (tagName: string, p: Pos, children: EC[], rs?: Pos[]): Element =>
    stamp({ type: 'element', tagName, position: p, properties: {}, children }, p, true, rs)
  const visiblePos = (c: EC, lim?: Pos): Pos | undefined => {
    if (!nonVoid(c)) {
      return c.type === 'text' ? c.position && txtPos(c.value, c.position, ls) : c.position
    }
    const [tight, vis] = [takeTightSpan(c, lim), hasText(c)]
    const span = md(c) ? undefined : joinAll(c.children, (x) => visiblePos(x, lim))
    return tight && (vis || lim) ? join(span, tight) : (span ?? (vis ? c.position : undefined))
  }
  const sp = (ns: EC[]): Pos[] =>
    ns.flatMap((c) => {
      const s = nonVoid(c) && !md(c) && (c.properties[struct] || !isBlock(c)) ? sp(c.children) : 0
      const r = s && s.length ? s : isBlock(c) ? (stamped.get(c) ?? c.position) : visiblePos(c)
      return Array.isArray(r) ? r : r && (!nonVoid(c) || !c.properties[struct]) ? [r] : []
    })
  const spans = (ns: EC[], x?: Pos) =>
    (x ? [x, ...sp(ns)] : sp(ns)).sort((a, b) => cmp(a.start, b.start) || cmp(a.end, b.end))
  const gaps = (pos: Pos, rs: readonly Pos[], cur = pos.start) =>
    [...rs, { start: pos.end, end: pos.end }].flatMap((r) => {
      const g = cmp(cur, r.start) < 0 ? [{ start: cur, end: r.start }] : []
      return ((cur = pick(cur, r.end, -1)), g)
    })
  const scope = (node: Element) => {
    let [out, run, span, rt]: [EC[], EC[], Pos | undefined, boolean] = [[], [], undefined, false]
    const [isLi, np, tight] = [node.tagName === 'li', node.position, takeTightSpan(node)]
    const [s, m] = [isLi ? np?.start : undefined, isLi && np ? taskPre.exec(at(np.start)) : null]
    const col = s && m ? s.column + m[1].length : 0
    const mk = col && s ? { start: pt(s.line, col), end: pt(s.line, col + 3) } : undefined
    const rs = () => (rt || !run.some(nonVoid) ? undefined : spans(run, out[0] ? undefined : mk))
    const flush = () => (
      out.push(...(span && run.some(hasText) ? [wrapEl('span', span, run, rs())] : run)),
      ([run, span, rt] = [[], undefined, false])
    )
    for (const c of node.children) {
      const lead = !out.length && !span ? mk : undefined
      if (c.type === 'element' && isBlock(c)) {
        const b = lead && { start: lead.start, end: c.position?.end ?? lead.end }
        void (b && c.tagName === 'p' && isCb(c.children[0]) && stamp(c, b, !c.position))
        out.push((flush(), c))
        continue
      }
      const ht = nonVoid(c) && tightKey in c.properties
      const pos = lead && isCb(c) ? lead : visiblePos(c, np)
      void (pos && span && pos.start.line > span.end.line + 1 && flush())
      run.push(((span = join(span, pos)), (rt ||= ht), c))
    }
    const [raw, vis] = [raws.has(node.tagName), run.some(hasText)]
    const s0 = (span = vis ? (!out.length && tight ? join(span, tight) : span) : undefined) ?? np
    return !out.length && s0 && ((raw && np && span) || (isLi && (span || vis)))
      ? void stamp(node, s0, raw, tight ? undefined : rs())
      : void (flush(), (node.children = out), (node.properties[struct] = 'true'))
  }
  const visit = (parent: Root | Element) =>
    parent.children.forEach((node, index) => {
      const isRoot = parent.type === 'root'
      let vp: Pos | undefined = isRoot && node.type === 'text' ? visiblePos(node) : undefined
      if (node.type === 'element') {
        visit(node)
        const { tagName: tag, position: pos, children: ch } = node
        const [leaf, isRaw] = [tag === 'summary' || tag === 'hr', raws.has(tag)]
        const [hasB, known] = [ch.some(isBlock), blocks.has(tag) || isRaw || leaf]
        const mixed = hasB && ch.some((c) => !isBlock(c) && hasText(c))
        const rawOk = isRaw && !!pos && (!isRoot || tag === 'details' || !mixed)
        const scoped = ['li', 'blockquote', 'ul', 'ol'].includes(tag) || rawOk
        if (scoped || (!known && hasB && !noNest.test(tag))) {
          scope(node)
        } else if (pos && known) {
          const rawB = pos.end.line > pos.start.line + 1 && rawTag.test(at(pos.start))
          stamp(node, pos, leaf, (isRaw && isRoot && mixed) || rawB ? spans(ch) : undefined)
        } else if (isRoot && !known) {
          vp = visiblePos(node) ?? ((node.properties[struct] = 'true'), undefined)
        }
        const cd = (unmark(ch), ch.find((c) => c.type === 'element' && c.tagName === 'code'))
        const cls = tag === 'pre' && cd?.type === 'element' ? cd.properties.className : null
        const wrap = pos && Array.isArray(cls) && cls.some((n) => specialCode.test(String(n)))
        void (wrap && (parent.children[index] = wrapEl('div', pos, [node], stamped.get(node))))
      }
      const ec = node.type === 'element' || node.type === 'text' ? node : null
      void (vp && ec && (parent.children[index] = wrapEl('span', vp, [ec], spans([ec]))))
    })
  return (visit(tree), unmark(tree.children))
}

const rp1: Plugins = [remarkGfm, tightRuns, remarkAutolinkLiteralProseBoundary]
const rp2: Plugins = [remarkCjkFriendly, remarkGitHubCallouts, remarkLineBreaks, remarkFrontmatter]
export const MARKDOWN_REMARK_PLUGINS: Plugins = [...rp1, ...rp2, remarkMath, remarkMarkdownDocLinks]
const norm: Plugins = [[rehypeSanitize, sanitizeSchema], rehypePreviewSourceScopes, rehypeSlug]
const hlOpts = { languages: MARKDOWN_CODE_LANGUAGES, plainText: ['carousel'] }
const exp: Plugins = [[rehypeHighlight, hlOpts], rehypeKatex]
export { norm as MARKDOWN_REHYPE_NORMALIZATION_PLUGINS, exp as MARKDOWN_REHYPE_EXPANSION_PLUGINS }
// Sanitize raw HTML before math and syntax expansion.
export const MARKDOWN_REHYPE_PLUGINS: Plugins = [rehypeMarkdownPreviewRaw, ...norm, ...exp]
