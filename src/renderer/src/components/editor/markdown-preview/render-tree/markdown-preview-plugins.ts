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
    '*': [...(defaultSchema.attributes?.['*'] ?? []), 'id'],
    a: [...(defaultSchema.attributes?.a ?? []), 'href', 'title'],
    blockquote: [
      ...(defaultSchema.attributes?.blockquote ?? []),
      GITHUB_CALLOUT_SANITIZE_ATTRIBUTE
    ],
    code: [
      ...(defaultSchema.attributes?.code ?? []),
      ['className', /^language-[\w-]+$/, 'math-inline', 'math-display']
    ],
    div: [...(defaultSchema.attributes?.div ?? []), ['className', /^language-[\w-]+$/], 'align'],
    details: [
      ...(defaultSchema.attributes?.details ?? []),
      'open',
      ['className', 'orca-details'],
      ['dataOrcaToggle', 'heading-1', 'heading-2', 'heading-3', 'heading-4', 'heading-5']
    ],
    h1: [...(defaultSchema.attributes?.h1 ?? []), 'id'],
    h2: [...(defaultSchema.attributes?.h2 ?? []), 'id'],
    h3: [...(defaultSchema.attributes?.h3 ?? []), 'id'],
    h4: [...(defaultSchema.attributes?.h4 ?? []), 'id'],
    h5: [...(defaultSchema.attributes?.h5 ?? []), 'id'],
    h6: [...(defaultSchema.attributes?.h6 ?? []), 'id'],
    img: [...(defaultSchema.attributes?.img ?? []), 'src', 'alt', 'title', 'width', 'height'],
    input: [...(defaultSchema.attributes?.input ?? []), 'type', 'checked', 'disabled'],
    pre: [...(defaultSchema.attributes?.pre ?? []), ['className', /^language-[\w-]+$/]],
    span: [...(defaultSchema.attributes?.span ?? []), ['className', /^hljs(?:-[\w-]+)?$/]],
    td: [...(defaultSchema.attributes?.td ?? []), 'align'],
    th: [...(defaultSchema.attributes?.th ?? []), 'align']
  }
}

type MarkdownPluginList = NonNullable<ReactMarkdownOptions['remarkPlugins']>

const sourceBlocks = new Set(['p', 'pre', 'table', 'blockquote', 'li', 'ul', 'ol'])
const rawBlocks = new Set(['div', 'section', 'details'])
const structuralContainer = 'data-inline-chat-structural-container'
type Position = NonNullable<Element['position']>

function remarkPreserveTightRuns() {
  function visit(node: MarkdownNode) {
    if (node.type === 'list' && !node.spread && !node.children.some((item) => item.spread)) {
      for (const item of node.children) {
        for (const child of item.children) {
          if (
            child.type === 'paragraph' &&
            (item.children.length > 1 || child.position?.start.line !== item.position?.end.line)
          ) {
            child.data = { ...child.data, hName: 'span' }
          }
        }
      }
    }
    if ('children' in node) {
      node.children.forEach(visit)
    }
  }
  return visit
}

function isSourceBlock(node: Element) {
  return (
    sourceBlocks.has(node.tagName) ||
    /^h[1-6]$/.test(node.tagName) ||
    typeof node.properties['data-source-line'] === 'number' ||
    !!node.properties[structuralContainer]
  )
}

export function renderedPreviewSourceSpan(node: Element): readonly [number, number] | null {
  return node.position && isSourceBlock(node) && !node.properties[structuralContainer]
    ? [node.position.start.line, node.position.end.line]
    : null
}

function columns({ start, end }: Position) {
  return { 'data-source-start-col': start.column, 'data-source-end-col': end.column }
}

function sourceBounds(position: Position) {
  return {
    ...columns(position),
    'data-source-line': position.start.line,
    'data-source-end-line': position.end.line
  }
}

function visiblePosition(child: ElementContent, source: string) {
  const position = child.position
  if (child.type === 'element') {
    return position
  }
  if (child.type !== 'text' || !child.value.trim() || !position) {
    return undefined
  }
  const { start, end } = position
  if (start.offset === undefined || end.offset === undefined || end.offset > source.length) {
    return position
  }
  const offset = start.offset
  const raw = source.slice(offset, end.offset)
  if (raw === raw.trim()) {
    return position
  }
  const leading = raw.length - raw.trimStart().length
  const last = raw.trimEnd().length
  const point = (index: number) => {
    const lines = raw.slice(0, index).split(/\r\n?|\n/)
    const column = (lines.length === 1 ? start.column : 1) + (lines.at(-1)?.length ?? 0)
    return { line: start.line + lines.length - 1, column, offset: offset + index }
  }
  return last > leading ? { start: point(leading), end: point(last) } : undefined
}

function scopeContainer(node: Element, source: string) {
  const children: ElementContent[] = []
  let run: ElementContent[] = []
  let span: Position | undefined
  let bounds: Position | undefined
  const flush = () => {
    const single = run.find(
      (child): child is Element =>
        child.type === 'element' && child.tagName === 'span' && child.position === span
    )
    if (span && single) {
      Object.assign(single.properties, sourceBounds(span))
    }
    if (span && !single) {
      children.push({
        type: 'element',
        tagName: 'span',
        position: span,
        properties: sourceBounds(span),
        children: run
      })
    } else {
      for (const child of run) {
        children.push(child)
      }
    }
    run = []
    span = undefined
  }
  for (const child of node.children) {
    const position = visiblePosition(child, source)
    if (position) {
      bounds = { start: bounds?.start ?? position.start, end: position.end }
    }
    if (child.type === 'element' && isSourceBlock(child)) {
      flush()
      children.push(child)
      continue
    }
    if (position) {
      if (span && position.start.line > span.end.line + 1) {
        flush()
      }
      span = span ? { start: span.start, end: position.end } : position
    }
    run.push(child)
  }
  if (rawBlocks.has(node.tagName) && !children.length && node.position) {
    Object.assign(node.properties, sourceBounds(node.position))
    return
  }
  if (bounds && node.position && !rawBlocks.has(node.tagName)) {
    node.position = bounds
  }
  if (
    node.tagName === 'li' &&
    !children.length &&
    (span || run.some((child) => child.type === 'text' && child.value.trim()))
  ) {
    return
  }
  flush()
  node.children = children
  node.properties[structuralContainer] = 'true'
}

function rehypePreviewSourceScopes() {
  function visit(parent: Root | Element, source: string) {
    parent.children.forEach((node, index) => {
      if (node.type !== 'element') {
        return
      }
      visit(node, source)
      const { tagName } = node
      if (
        parent.type === 'root' &&
        tagName === 'div' &&
        node.position &&
        !node.children.some((child) => child.type === 'element' && isSourceBlock(child))
      ) {
        Object.assign(node.properties, sourceBounds(node.position))
      } else if (
        ['li', 'blockquote', 'ul', 'ol'].includes(tagName) ||
        (parent.type !== 'root' && rawBlocks.has(tagName) && node.position)
      ) {
        scopeContainer(node, source)
      }
      const { position } = node
      if (position) {
        if (isSourceBlock(node)) {
          Object.assign(node.properties, columns(position))
        }
        if (tagName === 'summary' || tagName === 'hr') {
          Object.assign(node.properties, sourceBounds(position))
        } else if (tagName === 'pre') {
          const code = node.children.find(
            (child) => child.type === 'element' && child.tagName === 'code'
          )
          const classes = code?.type === 'element' ? code.properties.className : null
          if (
            Array.isArray(classes) &&
            classes.some((name) =>
              ['language-math', 'math-display', 'language-mermaid', 'language-carousel'].includes(
                String(name)
              )
            )
          ) {
            parent.children[index] = {
              type: 'element',
              tagName: 'div',
              properties: sourceBounds(position),
              position,
              children: [node]
            }
          }
        }
      }
    })
  }
  return (tree: Root, file: { value: unknown; data: Record<string, unknown> }) => {
    const source = file.data.markdownSource ?? file.value
    visit(tree, typeof source === 'string' ? source : '')
  }
}

export const MARKDOWN_REMARK_PLUGINS: MarkdownPluginList = [
  remarkGfm,
  remarkAutolinkLiteralProseBoundary,
  remarkCjkFriendly,
  remarkGitHubCallouts,
  remarkLineBreaks,
  remarkFrontmatter,
  remarkMath,
  remarkMarkdownDocLinks,
  remarkPreserveTightRuns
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
