import type { Options as ReactMarkdownOptions } from 'react-markdown'
import type { Element, Root } from 'hast'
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

const sourceBlocks = new Set(['p', 'pre', 'table', 'blockquote'])
const structuralContainer = 'data-inline-chat-structural-container'

function isSourceBlock(tagName: string) {
  return sourceBlocks.has(tagName) || /^h[1-6]$/.test(tagName)
}

function firstNestedBlock(item: Element) {
  return item.children.findIndex(
    (child) =>
      child.type === 'element' &&
      (isSourceBlock(child.tagName) ||
        child.tagName === 'ul' ||
        child.tagName === 'ol' ||
        typeof child.properties['data-source-line'] === 'number')
  )
}

export function renderedPreviewSourceSpan(node: Element): readonly [number, number] | null {
  const start = node.properties['data-source-line']
  const end = node.properties['data-source-end-line']
  if (typeof start === 'number' && typeof end === 'number') {
    return [start, end]
  }
  const leafItem = node.tagName === 'li' && !node.properties[structuralContainer]
  return node.position && (leafItem || isSourceBlock(node.tagName))
    ? [node.position.start.line, node.position.end.line]
    : null
}

function sourceBounds(start: number, end: number) {
  return { 'data-source-line': start, 'data-source-end-line': end }
}

function scopeListPrefix(item: Element, start: number) {
  const index = firstNestedBlock(item)
  if (index < 0) {
    return
  }
  item.properties[structuralContainer] = 'true'
  const next = item.children[index]?.position?.start.line
  if (index < 1 || !next || next <= start) {
    return
  }
  const prefix = item.children.slice(0, index)
  if (
    prefix.some(
      (child) => child.type === 'element' || (child.type === 'text' && child.value.trim())
    )
  ) {
    item.children.splice(0, index, {
      type: 'element',
      tagName: 'span',
      properties: sourceBounds(start, next - 1),
      children: prefix
    })
  }
}

function trimTrailingIndentation(position: NonNullable<Element['position']>, source: string) {
  const { start, end } = position
  if (end.offset === undefined || end.line <= start.line || end.offset > source.length) {
    return position
  }
  let { line, offset } = end
  while (line > start.line) {
    let cursor = offset
    while (cursor > 0 && (source[cursor - 1] === ' ' || source[cursor - 1] === '\t')) {
      cursor--
    }
    const newline = source[cursor - 1]
    if (newline !== '\n' && newline !== '\r') {
      break
    }
    offset = cursor - (newline === '\n' && source[cursor - 2] === '\r' ? 2 : 1)
    line--
  }
  if (line === end.line) {
    return position
  }
  let previous = offset
  while (previous > 0 && source[previous - 1] !== '\r' && source[previous - 1] !== '\n') {
    previous--
  }
  return { start, end: { line, offset, column: offset - previous + 1 } }
}

function rehypePreviewSourceScopes() {
  function visit(parent: Root | Element, source: string) {
    parent.children.forEach((node, index) => {
      if (node.type !== 'element') {
        return
      }
      visit(node, source)
      const { tagName } = node
      if (node.position) {
        const position = trimTrailingIndentation(node.position, source)
        node.position = position
        const bounds = sourceBounds(position.start.line, position.end.line)
        if (tagName === 'li') {
          scopeListPrefix(node, position.start.line)
        } else if (tagName === 'summary' || tagName === 'hr') {
          Object.assign(node.properties, bounds)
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
              properties: bounds,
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
