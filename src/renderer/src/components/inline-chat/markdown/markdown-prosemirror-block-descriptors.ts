import type { Editor } from '@tiptap/core'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { forEachRichMarkdownVisibleTextSegment } from '../../editor/rich-markdown/review/rich-markdown-visible-text-map'
import { getRichMarkdownSerializationDocument } from '../../editor/rich-markdown/schema/rich-markdown-trailing-paragraph'
import { extractHtmlBlockVisibleText, isNonRenderedHtmlComment } from './markdown-html-block-text'
import type { MarkdownBlockKind } from './markdown-source-ast-blocks'
import { normalizeMarkdownVisibleText } from './markdown-source-coordinates'

export type ProseMirrorBlockDescriptor = {
  /** ProseMirror node type name (e.g. 'paragraph', 'heading', 'codeBlock', 'bulletList') or MarkdownBlockKind. */
  readonly kind: string
  /** Rendered visible text of the top-level ProseMirror block. */
  readonly visibleText: string
  readonly headingLevel?: number
  /** True for truly empty paragraphs or non-rendered comment blocks; false preserves atom-only paragraphs (e.g. standalone image/inlineMath). */
  readonly isEmpty?: boolean
  /** True when the block is the synthetic trailing empty `<p>` from RichMarkdownTrailingParagraph. */
  readonly isSyntheticTrailingParagraph?: boolean
}

export type NormalizedAlignmentKind = MarkdownBlockKind | 'list' | 'unknown'

const HTML_BR_TAG_RE = /^<br\s*\/?>$/i
const BLOCK_HTML_OPEN_TAG_RE =
  /^<(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:\s|\/?>|$)/i

const PROSEMIRROR_KIND_MAP: Record<string, NormalizedAlignmentKind> = {
  heading: 'heading',
  h1: 'heading',
  h2: 'heading',
  h3: 'heading',
  h4: 'heading',
  h5: 'heading',
  h6: 'heading',
  paragraph: 'paragraph',
  p: 'paragraph',
  blockquote: 'blockquote',
  callout: 'blockquote',
  bulletlist: 'bullet-list',
  'bullet-list': 'bullet-list',
  ul: 'bullet-list',
  orderedlist: 'ordered-list',
  'ordered-list': 'ordered-list',
  ol: 'ordered-list',
  tasklist: 'task-list',
  'task-list': 'task-list',
  list: 'list',
  codeblock: 'code',
  'code-block': 'code',
  code: 'code',
  pre: 'code',
  table: 'table',
  horizontalrule: 'thematic-break',
  thematicbreak: 'thematic-break',
  'thematic-break': 'thematic-break',
  hr: 'thematic-break',
  blockmath: 'math',
  math: 'math',
  rawmarkdownhtmlblock: 'html',
  details: 'html',
  orcadetails: 'html',
  html: 'html',
  footnotedefinition: 'footnote-definition',
  'footnote-definition': 'footnote-definition'
}

export function normalizeProseMirrorBlockKind(rawKind: string): NormalizedAlignmentKind {
  return PROSEMIRROR_KIND_MAP[rawKind.trim().toLowerCase()] ?? 'unknown'
}

function hasNonTextInlineAtom(node: ProseMirrorNode): boolean {
  let found = false
  node.descendants((descendant) => {
    // Exclude rawMarkdownHtmlInline so multi-line HTML comments do not masquerade as standalone image/math atoms.
    if (
      descendant.isLeaf &&
      !descendant.isText &&
      descendant.type.name !== 'hardBreak' &&
      descendant.type.name !== 'rawMarkdownHtmlInline'
    ) {
      found = true
      return false
    }
    return true
  })
  return found
}

function isSingleLineBlockHtmlParagraph(node: ProseMirrorNode): boolean {
  if (node.type.name !== 'paragraph' || node.childCount < 1) {
    return false
  }
  const first = node.firstChild
  if (first?.type.name !== 'rawMarkdownHtmlInline') {
    return false
  }
  const rawOpen = typeof first.attrs?.value === 'string' ? first.attrs.value.trim() : ''
  return BLOCK_HTML_OPEN_TAG_RE.test(rawOpen)
}

function readBlockVisibleTextWithoutRawHtmlTags(block: ProseMirrorNode): string {
  const parts: string[] = []
  forEachRichMarkdownVisibleTextSegment(block, 0, block.content.size, (segment) => {
    if (segment.kind === 'read-only-atom') {
      const atomNode = block.nodeAt(segment.from)
      if (atomNode?.type.name === 'rawMarkdownHtmlInline') {
        const raw = typeof atomNode.attrs?.value === 'string' ? atomNode.attrs.value.trim() : ''
        if (HTML_BR_TAG_RE.test(raw)) {
          parts.push('\n')
        }
        return true
      }
    }
    parts.push(segment.text)
    return true
  })
  return parts.join('')
}

export function readProseMirrorTopLevelBlockDescriptors(
  editor: Editor
): ProseMirrorBlockDescriptor[] {
  const fullDoc = editor.state.doc
  const serializationDoc = getRichMarkdownSerializationDocument(editor)
  const descriptors: ProseMirrorBlockDescriptor[] = []
  fullDoc.forEach((child, _offset, index) => {
    const typeName = child.type.name
    const rawLevel = child.attrs?.level
    const isSynthetic = index >= serializationDoc.childCount
    if (typeName === 'blockMath') {
      const latex = typeof child.attrs?.latex === 'string' ? child.attrs.latex : ''
      descriptors.push({
        kind: typeName,
        visibleText: latex,
        isEmpty: false,
        ...(isSynthetic ? { isSyntheticTrailingParagraph: true } : {})
      })
      return
    }
    if (typeName === 'rawMarkdownHtmlBlock') {
      const rawHtml = typeof child.attrs?.value === 'string' ? child.attrs.value : ''
      const isCommentOnly = isNonRenderedHtmlComment(rawHtml)
      descriptors.push({
        kind: typeName,
        visibleText: isCommentOnly ? '' : extractHtmlBlockVisibleText(rawHtml),
        isEmpty: isCommentOnly,
        ...(isSynthetic ? { isSyntheticTrailingParagraph: true } : {})
      })
      return
    }
    const visibleText = readBlockVisibleTextWithoutRawHtmlTags(child)
    if (isSingleLineBlockHtmlParagraph(child)) {
      descriptors.push({
        kind: 'html',
        visibleText,
        isEmpty: false,
        ...(isSynthetic ? { isSyntheticTrailingParagraph: true } : {})
      })
      return
    }
    const isEmptyParagraph =
      typeName === 'paragraph' &&
      (child.content.size === 0 ||
        (!hasNonTextInlineAtom(child) && normalizeMarkdownVisibleText(visibleText).length === 0))
    descriptors.push({
      kind: typeName,
      visibleText,
      ...(typeof rawLevel === 'number' ? { headingLevel: rawLevel } : {}),
      ...(typeName === 'paragraph' ? { isEmpty: isEmptyParagraph } : {}),
      ...(isSynthetic ? { isSyntheticTrailingParagraph: true } : {})
    })
  })
  return descriptors
}
