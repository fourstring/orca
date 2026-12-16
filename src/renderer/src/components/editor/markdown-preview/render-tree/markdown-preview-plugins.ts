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
const voidMedia = new Set(['img', 'hr', 'input'])
const specialCode = /^(?:language-(?:math|mermaid|carousel)|math-display)$/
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

const isBlock = (node: ElementContent): node is Element =>
  node.type === 'element' && isSourceBlock(node)

const isTaskCheckbox = (node: ElementContent | undefined) =>
  node?.type === 'element' && node.tagName === 'input' && node.properties.type === 'checkbox'

function chatBounds({ start, end }: Position) {
  return {
    'data-inline-chat-source-line': start.line,
    'data-inline-chat-source-end-line': end.line,
    'data-inline-chat-start-col': start.column,
    'data-inline-chat-end-col': end.column
  }
}

function sourceBounds(position: Position) {
  return {
    ...chatBounds(position),
    'data-source-line': position.start.line,
    'data-source-end-line': position.end.line
  }
}

function hasText(node: ElementContent): boolean {
  return node.type === 'text'
    ? node.value.trim().length > 0
    : node.type === 'element' && (voidMedia.has(node.tagName) || node.children.some(hasText))
}

function textPosition(text: string, pos: Position, lines: readonly string[]) {
  const parts = text.split(/\r\n?|\n/)
  const first = parts.findIndex((line) => line.trim())
  if (first === -1) {
    return undefined
  }
  const last = parts.findLastIndex((line) => line.trim())
  const [startLine, endLine] = [pos.start.line + first, pos.start.line + last]
  const [head, tail] = [parts[first].trim(), parts[last].trimEnd()]
  const lead = parts[first].length - parts[first].trimStart().length
  const [firstLine, lastLine] = [lines[startLine - 1] ?? '', lines[endLine - 1] ?? '']
  const startHit = firstLine.indexOf(head, first ? 0 : Math.max(0, pos.start.column + lead - 1))
  const startCol = startHit !== -1 ? startHit + 1 : first ? 1 : pos.start.column + lead
  const endText = tail.trimStart()
  const endHit = lastLine.indexOf(endText, startLine === endLine ? Math.max(0, startCol - 1) : 0)
  const fallback =
    last === parts.length - 1 && tail === parts[last]
      ? pos.end.column
      : (lastLine.length ||
          (startLine === endLine ? startCol + endText.length - 1 : endText.length)) + 1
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
  let span: Position | undefined
  for (const nested of child.children) {
    const position = visiblePosition(nested, lines)
    if (position) {
      span = { start: span?.start ?? position.start, end: position.end }
    }
  }
  return span ?? (hasText(child) ? child.position : undefined)
}

function taskMarker(node: Element, lines: readonly string[]) {
  const start = node.position?.start
  const slice = start ? (lines[start.line - 1]?.slice(start.column - 1) ?? '') : ''
  const prefix =
    node.tagName === 'li' && /^(?:[-*+]|\d{1,9}[.)])[ \t]+(?=\[[ xX]\])/.exec(slice)?.[0]
  if (!start || !prefix) {
    return undefined
  }
  const column = start.column + prefix.length
  return { start: { line: start.line, column }, end: { line: start.line, column: column + 3 } }
}

function scopeContainer(node: Element, lines: readonly string[]) {
  const children: ElementContent[] = []
  let run: ElementContent[] = []
  let span: Position | undefined
  const marker = taskMarker(node, lines)
  const flush = () => {
    if (span) {
      children.push({
        type: 'element',
        tagName: 'span',
        position: span,
        properties: sourceBounds(span),
        children: run
      })
    } else {
      children.push(...run)
    }
    run = []
    span = undefined
  }
  for (const child of node.children) {
    const leading = !children.length && !span ? marker : undefined
    if (isBlock(child)) {
      if (leading && child.tagName === 'p' && isTaskCheckbox(child.children[0])) {
        const bounds = { start: leading.start, end: child.position?.end ?? leading.end }
        Object.assign(child.properties, child.position ? chatBounds(bounds) : sourceBounds(bounds))
      }
      flush()
      children.push(child)
      continue
    }
    const position = leading && isTaskCheckbox(child) ? leading : visiblePosition(child, lines)
    if (position) {
      if (span && position.start.line > span.end.line + 1) {
        flush()
      }
      span = { start: span?.start ?? position.start, end: position.end }
    }
    run.push(child)
  }
  const raw = rawBlocks.has(node.tagName)
  if (
    !children.length &&
    ((raw && node.position && span) || (node.tagName === 'li' && (span || run.some(hasText))))
  ) {
    if (span) {
      Object.assign(node.properties, raw ? sourceBounds(span) : chatBounds(span))
    }
    return
  }
  flush()
  node.children = children
  node.properties[structuralContainer] = 'true'
}

function rehypePreviewSourceScopes() {
  function visit(parent: Root | Element, lines: readonly string[]) {
    parent.children.forEach((node, index) => {
      if (node.type !== 'element') {
        return
      }
      visit(node, lines)
      const { tagName, position } = node
      if (position && isSourceBlock(node)) {
        Object.assign(node.properties, chatBounds(position))
      }
      const scopedRaw =
        rawBlocks.has(tagName) &&
        !!position &&
        (parent.type !== 'root' ||
          (tagName !== 'details' &&
            (!node.children.some(isBlock) ||
              !node.children.some((child) => !isBlock(child) && hasText(child)))))
      if (['li', 'blockquote', 'ul', 'ol'].includes(tagName) || scopedRaw) {
        scopeContainer(node, lines)
      }
      if (!position) {
        return
      }
      if (tagName === 'summary' || tagName === 'hr') {
        Object.assign(node.properties, sourceBounds(position))
      } else if (tagName === 'pre') {
        const code = node.children.find(
          (child) => child.type === 'element' && child.tagName === 'code'
        )
        const classes = code?.type === 'element' ? code.properties.className : null
        if (Array.isArray(classes) && classes.some((name) => specialCode.test(String(name)))) {
          parent.children[index] = {
            type: 'element',
            tagName: 'div',
            properties: sourceBounds(position),
            position,
            children: [node]
          }
        }
      }
    })
  }
  return (tree: Root, file: { value: unknown; data: Record<string, unknown> }) => {
    const source = file.data.markdownSource ?? file.value
    visit(tree, (typeof source === 'string' ? source : '').split(/\r\n?|\n/))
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
