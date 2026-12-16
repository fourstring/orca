import type { Options as ReactMarkdownOptions } from 'react-markdown'
import type { Element, ElementContent as EC, Root } from 'hast'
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
const nonce = createNonSecureContextUuid().replaceAll('-', '')
const tightPat = new RegExp(`^${nonce}:(\\d+):(\\d+):(\\d+):(\\d+)$`)
type Attr = NonNullable<NonNullable<typeof defaultSchema.attributes>[string]>[number]
const { attributes: da, protocols: dp, tagNames: dt } = defaultSchema
const allow = (t: string, ...e: Attr[]) => [t, [...(da?.[t] ?? []), ...e]]
const la: Attr = ['className', /^language-[\w-]+$/]
const ta: Attr = [tightKey, tightPat]
const tg: Attr = ['dataOrcaToggle', ...[1, 2, 3, 4, 5].map((n) => `heading-${n}`)]
const ap = (k: 'href' | 'src', ...v: string[]) => [...(dp?.[k] ?? []), ...v]
const sanitizeSchema = {
  ...defaultSchema,
  clobberPrefix: MARKDOWN_PREVIEW_HTML_ID_PREFIX,
  tagNames: [...(dt ?? []), 'details', 'summary', 'kbd', 'sub', 'sup', 'ins'],
  // Why: keep file:// through sanitize so clicks open the target; attachment: is inert.
  protocols: { ...dp, href: ap('href', 'file'), src: ap('src', 'file', 'attachment') },
  attributes: {
    ...da,
    ...Object.fromEntries([
      ...'*,id;h1,id;h2,id;h3,id;h4,id;h5,id;h6,id;a,href,title;td,align;th,align;img,src,alt,title,width,height;input,type,checked,disabled'
        .split(';')
        .map((s) => allow(s.split(',')[0], ...s.split(',').slice(1))),
      allow('blockquote', GITHUB_CALLOUT_SANITIZE_ATTRIBUTE),
      allow('code', ['className', /^language-[\w-]+$/, 'math-inline', 'math-display']),
      allow('div', la, 'align'),
      allow('details', 'open', ['className', 'orca-details'], tg),
      allow('li', ta),
      allow('pre', la),
      allow('span', ['className', /^hljs(?:-[\w-]+)?$/], ta)
    ])
  }
}

type Plugins = NonNullable<ReactMarkdownOptions['remarkPlugins']>
type Pos = NonNullable<Element['position']>
type Point = Pos['start']
type RP = { start?: Partial<Point>; end?: Partial<Point> }
type RN = { type: string; value?: unknown; position?: RP; children?: readonly RN[] }

const blocks = new Set('p,pre,table,blockquote,li,ul,ol,h1,h2,h3,h4,h5,h6'.split(','))
const [raws, voids] = [new Set(['div', 'section', 'details']), new Set(['img', 'hr', 'input'])]
const [noNest, ic] = [/^(?:d[dt]|t(?:head|body|foot|[drh]))$/, 'data-inline-chat-']
const taskPre = /^((?:[-*+]|\d{1,9}[.)])[ \t]+)\[[ xX]\]/
const pfx = /^(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t])))*/
const specialCode = /^(?:language-(?:math|mermaid|carousel)|math-display)$/
const icKeys = 'source-line,source-end-line,start-col,end-col'.split(',').map((k) => ic + k)
const [rawComments, runRaw] = [new WeakMap<object, Pos[]>(), rehypeRaw()]
const pt = (line: number, column: number) => ({ line, column })
const cmp = (a: Point, b: Point) => a.line - b.line || a.column - b.column
const pick = (a: Point, b: Point, s: number) => (cmp(a, b) * s <= 0 ? a : b)
const join = (a?: Pos, b?: Pos): Pos | undefined =>
  !a || !b ? (a ?? b) : { start: pick(a.start, b.start, 1), end: pick(a.end, b.end, -1) }
const joinAll = <T>(ns: T[], f: (x: T) => Pos | undefined) =>
  ns.reduce<Pos | undefined>((a, x) => join(a, f(x)), undefined)
const splitLines = (v: unknown) => (typeof v === 'string' ? v : '').split(/\r\n?|\n/)
const hasPt = (p?: Partial<Point>): p is Point =>
  typeof p?.line === 'number' && typeof p.column === 'number'
const fmtPos = ({ start: s, end: e }: Pos) => `${s.line}:${s.column}:${e.line}:${e.column}`
const qd = (l: string, c: number) => (pfx.exec(l.slice(0, c - 1))![0].match(/>/g) ?? []).length
const col0 = (l: string, q: number) => new RegExp(`^(?:[ \\t]*>){0,${q}}[ \\t]*`).exec(l)![0].length

export function rehypeMarkdownPreviewRaw() {
  return (tree: Root, file: Parameters<typeof runRaw>[1]) => {
    const ls = splitLines(file.data.markdownSource ?? file.value)
    const [shifts, cs] = [new Map<number, [number, number]>(), Array<Pos>()]
    const scan = (n: RN) => {
      const p = n.position
      if (n.type === 'raw' && typeof n.value === 'string' && hasPt(p?.start) && hasPt(p.end)) {
        const [sl, el, ec] = [p.start.line, p.end.line, p.end.column]
        splitLines(n.value).forEach((row, k) => {
          const [line, last, doc] = [sl + k, sl + k === el, ls[sl + k - 1] ?? '']
          const d = (last ? doc.slice(0, ec - 1) : doc).length - row.length
          if (k && line <= el && (d > 0 || (d < 0 && (!last || ec > doc.length)))) {
            shifts.set(line, [d, last ? row.length + 1 : Infinity])
          }
        })
      }
      n.children?.forEach((c, i, ch) => {
        const end = ch[i - 1]?.position?.end
        // Anchor synthetic inter-block newlines so parse5 preserves raw trailing-text end positions.
        if (c.type === 'text' && c.value === '\n' && !c.position && hasPt(end)) {
          c.position = { start: { ...end }, end: { ...end } }
        }
        scan(c)
      })
    }
    const shift = (p?: Partial<Point>) => {
      const [e, lim] = hasPt(p) ? [shifts.get(p.line), (ls[p.line - 1]?.length ?? 0) + 1] : []
      return e && hasPt(p) && p.column <= e[1]
        ? { ...p, column: Math.max(1, Math.min(lim!, p.column + e[0])) }
        : p
    }
    const fix = (n: RN, prev?: RN) => {
      const [p, pe] = [n.position, prev?.position?.end]
      const [s0, e] = p && shifts.size ? [shift(p.start), shift(p.end)] : [p?.start, p?.end]
      const s = !hasPt(s0) && hasPt(e) && hasPt(pe) && cmp(pe, e) <= 0 ? { ...pe } : s0
      n.position = p ? { start: s, end: e } : p
      if (n.type === 'comment' && hasPt(s) && hasPt(e)) {
        cs.push({ start: s, end: e })
      }
      n.children?.forEach((c, i, ch) => fix(c, ch[i - 1]))
    }
    const out = (scan(tree), runRaw(tree, file))
    return (fix(out), rawComments.set(file.data, cs), out)
  }
}

function txtPos(text: string, pos: Pos, ls: readonly string[]) {
  const parts = splitLines(text)
  const [f, l] = [parts.findIndex((x) => x.trim()), parts.findLastIndex((x) => x.trim())]
  if (f === -1 || pos.start.line + l > pos.end.line) {
    return f === -1 ? undefined : pos
  }
  const [sLine, eLine] = [pos.start.line + f, pos.start.line + l]
  const [fLine, lLine, p0, p1] = [ls[sLine - 1] ?? '', ls[eLine - 1] ?? '', parts[f], parts[l]]
  const q = f || l < parts.length - 1 ? qd(ls[pos.start.line - 1] ?? '', pos.start.column) : 0
  const same = sLine === eLine
  const sCol = f ? col0(fLine, q) + 1 : pos.start.column + p0.length - p0.trimStart().length
  const lim = eLine === pos.end.line ? Math.max(0, pos.end.column - 1) : lLine.length
  const end =
    l === parts.length - 1
      ? Math.max(same ? sCol : 1, pos.end.column - (p1.length - p1.trimEnd().length))
      : Math.max(same ? sCol : col0(lLine, q) + 1, lLine.slice(0, lim).trimEnd().length + 1)
  return { start: pt(sLine, sCol), end: pt(eLine, end) }
}

function mdastSpan(n: MD, ls: readonly string[]): Pos | undefined {
  if (n.type === 'html' || n.type === 'break') {
    return undefined
  }
  if (!('children' in n) || n.type === 'link' || n.type === 'linkReference') {
    return n.type === 'text' ? n.position && txtPos(n.value, n.position, ls) : n.position
  }
  const s = joinAll(n.children, (c) => mdastSpan(c, ls))
  return s && (n.type === 'paragraph' ? s : (n.position ?? s))
}

const markTight = (node: MD, ls: readonly string[]) => {
  if (node.type === 'list' && !node.spread && !node.children.some((i) => i.spread)) {
    for (const it of node.children) {
      for (const c of it.children.filter((x) => x.type === 'paragraph')) {
        const span = mdastSpan(c, ls)
        const wrap = it.children.length > 1 || c.position?.start.line !== it.position?.end.line
        const t = wrap ? c : span ? it : null
        if (t) {
          const p = span && { ...t.data?.hProperties, [tightKey]: `${nonce}:${fmtPos(span)}` }
          t.data = { ...t.data, ...(wrap && { hName: 'span' }), ...(p && { hProperties: p }) }
        }
      }
    }
  }
  ;('children' in node ? node.children : []).forEach((c) => markTight(c, ls))
}
const tightRuns = () => (t: MD, f: { value: unknown }) => markTight(t, splitLines(f.value))

const isBlock = (n: EC): n is Element =>
  n.type === 'element' &&
  (blocks.has(n.tagName) || !!n.properties['data-source-line'] || !!n.properties[struct])
const isCb = (n?: EC) =>
  n?.type === 'element' && n.tagName === 'input' && n.properties.type === 'checkbox'
const hasText = (n: EC): boolean =>
  n.type === 'text'
    ? !!n.value.trim()
    : n.type === 'element' && (voids.has(n.tagName) || n.children.some(hasText))

function takeTightSpan(node: Element, limit = node.position): Pos | undefined {
  const [raw] = [node.properties[tightKey], delete node.properties[tightKey]]
  const m = typeof raw === 'string' ? tightPat.exec(raw) : null
  const [s, e, b] = m ? [pt(+m[1], +m[2]), pt(+m[3], +m[4]), limit] : []
  const ok = !!s && !!e && cmp(s, e) <= 0 && (!b || (cmp(s, b.start) >= 0 && cmp(e, b.end) <= 0))
  return ok ? { start: s, end: e } : undefined
}

function rehypePreviewSourceScopes() {
  const clearTight = (ns: Root['children']) =>
    ns.forEach((c) => c.type === 'element' && delete c.properties[tightKey])
  return (tree: Root, file: { value: unknown; data: Record<string, unknown> }) => {
    const ls = splitLines(file.data.markdownSource ?? file.value)
    const [cs, stamped] = [rawComments.get(file.data) ?? [], new WeakMap<Element, Pos>()]
    const bounds = ({ start: s, end: e }: Pos, src?: boolean, ex: readonly Pos[] = []) => {
      const hit = (c: Pos) => cmp(c.start, e) < 0 && cmp(c.end, s) > 0
      const cmt = [...cs, ...ex].filter(hit).map(fmtPos).join(',')
      return {
        ...Object.fromEntries(icKeys.map((k, i) => [k, [s.line, e.line, s.column, e.column][i]])),
        ...(src && { 'data-source-line': s.line, 'data-source-end-line': e.line }),
        ...(cmt && { [`${ic}comments`]: cmt })
      }
    }
    const stamp = (el: Element, p: Pos, src?: boolean, ex?: readonly Pos[]) =>
      Object.assign((stamped.set(el, p), el.properties), bounds(p, src, ex))
    const wrapEl = (tagName: string, p: Pos, ch: EC[]): Element => {
      return { type: 'element', tagName, position: p, properties: bounds(p, true), children: ch }
    }
    const visiblePos = (c: EC, lim?: Pos): Pos | undefined => {
      if (c.type !== 'element' || voids.has(c.tagName)) {
        return c.type === 'text' ? c.position && txtPos(c.value, c.position, ls) : c.position
      }
      const [tight, vis] = [takeTightSpan(c, lim), hasText(c)]
      const span = joinAll(c.children, (x) => visiblePos(x, lim))
      return tight && (vis || lim) ? join(span, tight) : (span ?? (vis ? c.position : undefined))
    }
    const mixedGaps = (pos: Pos, ch: EC[]) => {
      const sp = (ns: EC[]): Pos[] =>
        ns.flatMap((c) => {
          const r = isBlock(c) ? (stamped.get(c) ?? c.position) : visiblePos(c)
          return c.type === 'element' && c.properties[struct] ? sp(c.children) : r ? [r] : []
        })
      let cur = pos.start
      const rs = sp(ch).sort((a, b) => cmp(a.start, b.start) || cmp(a.end, b.end))
      const gs = rs.flatMap((r) => {
        const g = cmp(cur, r.start) < 0 ? [{ start: cur, end: r.start }] : []
        return ((cur = pick(cur, r.end, -1)), g)
      })
      return cmp(cur, pos.end) < 0 ? [...gs, { start: cur, end: pos.end }] : gs
    }
    const scope = (node: Element) => {
      let [out, run, span]: [EC[], EC[], Pos | undefined] = [[], [], undefined]
      const [isLi, np, tight] = [node.tagName === 'li', node.position, takeTightSpan(node)]
      const s = isLi ? np?.start : undefined
      const m = s ? taskPre.exec(ls[s.line - 1]?.slice(s.column - 1) ?? '') : null
      const col = s && m ? s.column + m[1].length : 0
      const marker = col && s ? { start: pt(s.line, col), end: pt(s.line, col + 3) } : undefined
      const flush = () => (
        out.push(...(span && run.some(hasText) ? [wrapEl('span', span, run)] : run)),
        ([run, span] = [[], undefined])
      )
      for (const child of node.children) {
        const lead = !out.length && !span ? marker : undefined
        if (isBlock(child)) {
          if (lead && child.tagName === 'p' && isCb(child.children[0])) {
            const b = { start: lead.start, end: child.position?.end ?? lead.end }
            stamp(child, b, !child.position)
          }
          out.push((flush(), child))
          continue
        }
        const pos = lead && isCb(child) ? lead : visiblePos(child, np)
        if (pos && span && pos.start.line > span.end.line + 1) {
          flush()
        }
        run.push(((span = join(span, pos)), child))
      }
      const [raw, vis] = [raws.has(node.tagName), run.some(hasText)]
      const s0 = (span = vis ? (!out.length && tight ? join(span, tight) : span) : undefined) ?? np
      if (!out.length && s0 && ((raw && np && span) || (isLi && (span || vis)))) {
        return void stamp(node, s0, raw)
      }
      return void (flush(), (node.children = out), (node.properties[struct] = 'true'))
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
            stamp(node, pos, leaf, isRaw && isRoot && mixed ? mixedGaps(pos, ch) : undefined)
          } else if (isRoot && !known) {
            vp = visiblePos(node) ?? ((node.properties[struct] = 'true'), undefined)
          }
          const cd = (clearTight(ch), ch.find((c) => c.type === 'element' && c.tagName === 'code'))
          const cls = tag === 'pre' && cd?.type === 'element' ? cd.properties.className : null
          if (pos && Array.isArray(cls) && cls.some((n) => specialCode.test(String(n)))) {
            parent.children[index] = wrapEl('div', pos, [node])
          }
        }
        if (vp && (node.type === 'element' || node.type === 'text')) {
          parent.children[index] = wrapEl('span', vp, [node])
        }
      })
    return (visit(tree), clearTight(tree.children))
  }
}

const rp1: Plugins = [remarkGfm, tightRuns, remarkAutolinkLiteralProseBoundary]
const rp2: Plugins = [remarkCjkFriendly, remarkGitHubCallouts, remarkLineBreaks, remarkFrontmatter]
export const MARKDOWN_REMARK_PLUGINS: Plugins = [...rp1, ...rp2, remarkMath, remarkMarkdownDocLinks]
const norm: Plugins = [[rehypeSanitize, sanitizeSchema], rehypePreviewSourceScopes, rehypeSlug]
const hlOpts = { languages: MARKDOWN_CODE_LANGUAGES, plainText: ['carousel'] }
const exp: Plugins = [[rehypeHighlight, hlOpts], rehypeKatex]
export const MARKDOWN_REHYPE_NORMALIZATION_PLUGINS = norm
export const MARKDOWN_REHYPE_EXPANSION_PLUGINS = exp
// Sanitize raw HTML before math and syntax expansion.
export const MARKDOWN_REHYPE_PLUGINS: Plugins = [rehypeMarkdownPreviewRaw, ...norm, ...exp]
