import { selectedTextEdges } from '../../../../../shared/native-chat/input/quotes/native-chat-quote-selection'
import { MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES } from '../../../../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import { isUtf8ByteLengthWithinLimit } from '../../../../../shared/text/utf8-byte-limits'
import type { InlineChatAnchorRect } from '@/store/slices/inline-chat/inline-chat-store-types'
import { normalizeMarkdownVisibleText } from '@/components/inline-chat/markdown/markdown-inline-anchor-mapper'
import {
  findDedicatedDisplayMathBlock,
  findEnclosingDisplayMathElement,
  isNodeInsidePreviewChrome,
  isPreviewChromeElement,
  parsePreviewSourceLineRange,
  rangeIntersectsUnsafePreviewContent
} from './inline-chat-markdown-preview-dom-chrome'
import { hasNonWhitespaceText } from './inline-chat-monaco-range-preflight'

export function isCodeBlockDomElement(element: HTMLElement): boolean {
  return (
    element.tagName === 'PRE' ||
    element.querySelector(':scope > pre, :scope > .code-block-wrapper > pre') !== null
  )
}

const DOM_BLOCK_BOUNDARY_TAGS = new Set(
  'ADDRESS ARTICLE ASIDE BLOCKQUOTE BR DD DETAILS DIV DL DT FIGCAPTION FIGURE H1 H2 H3 H4 H5 H6 HR LI OL P PRE SECTION SUMMARY TABLE TD TH TR UL'.split(
    ' '
  )
)

export type DomBlockBounds = {
  readonly element: HTMLElement
  readonly startLine: number
  readonly endLine: number
}

export type InspectedPreviewDomSelection = {
  readonly domRange: Range
  readonly bodyRoot: HTMLElement
  readonly hasMarkdownBody: boolean
  readonly isVirtualizedPreview: boolean
  readonly isDisplayMathSelection: boolean
  readonly rawVisible: string
  readonly selectedVisibleText: string
  readonly normalizedNeedle: string
  readonly firstBlock: DomBlockBounds
  readonly lastBlock: DomBlockBounds
  readonly outerFirstBlock: DomBlockBounds | null
  readonly outerLastBlock: DomBlockBounds | null
  readonly virtualFirstBlockLines: { readonly startLine: number; readonly endLine: number } | null
  readonly virtualLastBlockLines: { readonly startLine: number; readonly endLine: number } | null
  readonly mdBlockStartLine: number
  readonly mdBlockEndLine: number
}

function parseElementBlockBounds(element: HTMLElement): DomBlockBounds | null {
  const parsed = parsePreviewSourceLineRange(
    element.dataset.sourceLine,
    element.dataset.sourceEndLine
  )
  return parsed ? { element, ...parsed } : null
}

function readDomBlockBounds(node: Node, bodyRoot: HTMLElement): DomBlockBounds | null {
  const hostElement = node instanceof Element ? node : node.parentElement
  const block = hostElement?.closest<HTMLElement>('[data-source-line][data-source-end-line]')
  if (!block || !bodyRoot.contains(block)) {
    return null
  }
  return parseElementBlockBounds(block)
}

function readOutermostDomBlockBounds(node: Node, bodyRoot: HTMLElement): DomBlockBounds | null {
  let current: Element | null = node instanceof Element ? node : node.parentElement
  let outermost: DomBlockBounds | null = null
  while (current && current !== bodyRoot) {
    if (
      current instanceof HTMLElement &&
      current.hasAttribute('data-source-line') &&
      current.hasAttribute('data-source-end-line')
    ) {
      const parsed = parseElementBlockBounds(current)
      if (parsed) {
        outermost = parsed
      }
    }
    current = current.parentElement
  }
  return outermost
}

function readVirtualRowSourceLines(
  node: Node,
  bodyRoot: HTMLElement
): { readonly startLine: number; readonly endLine: number } | null {
  const hostElement = node instanceof Element ? node : node.parentElement
  const row = hostElement?.closest<HTMLElement>(
    '[data-preview-block-source-line][data-preview-block-source-end-line]'
  )
  if (!row || !bodyRoot.contains(row)) {
    return null
  }
  return parsePreviewSourceLineRange(
    row.dataset.previewBlockSourceLine,
    row.dataset.previewBlockSourceEndLine
  )
}

function hasVirtualPreviewAncestorInBody(node: Node, bodyRoot: HTMLElement): boolean {
  const hostElement = node instanceof Element ? node : node.parentElement
  const virtualContainer = hostElement?.closest('[data-markdown-virtual-preview="true"]')
  return Boolean(virtualContainer && bodyRoot.contains(virtualContainer))
}

export function inspectDomMarkdownPreviewSelection(
  root: HTMLElement,
  content: string
): InspectedPreviewDomSelection | null {
  if (typeof window === 'undefined' || !hasNonWhitespaceText(content)) {
    return null
  }
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) {
    return null
  }
  const domRange = selection.getRangeAt(0)
  const markdownBody = root.classList.contains('markdown-body')
    ? root
    : root.querySelector<HTMLElement>('.markdown-body')
  const hasMarkdownBody = markdownBody !== null
  const bodyRoot = markdownBody ?? root
  if (!bodyRoot.contains(domRange.commonAncestorContainer)) {
    return null
  }
  const edges = selectedTextEdges(domRange)
  const rawVisible = selection.toString()
  const normalizedNeedle = normalizeMarkdownVisibleText(rawVisible)
  if (
    !edges ||
    normalizedNeedle.length === 0 ||
    isNodeInsidePreviewChrome(bodyRoot, hasMarkdownBody, domRange.commonAncestorContainer) ||
    isNodeInsidePreviewChrome(bodyRoot, hasMarkdownBody, edges.first) ||
    isNodeInsidePreviewChrome(bodyRoot, hasMarkdownBody, edges.last) ||
    rangeIntersectsUnsafePreviewContent(domRange, bodyRoot, hasMarkdownBody, edges)
  ) {
    return null
  }
  const selectedVisibleText = rawVisible.trim()
  if (!isUtf8ByteLengthWithinLimit(selectedVisibleText, MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES)) {
    return null
  }

  const firstBlock = readDomBlockBounds(edges.first, bodyRoot)
  const lastBlock = readDomBlockBounds(edges.last, bodyRoot)
  // Require verified source-line bounds on every Preview selection (never allow unbounded whole-doc lookup).
  if (!firstBlock || !lastBlock) {
    return null
  }
  const firstDisplayMath = findEnclosingDisplayMathElement(edges.first, bodyRoot)
  const lastDisplayMath = findEnclosingDisplayMathElement(edges.last, bodyRoot)
  if (firstDisplayMath !== lastDisplayMath) {
    return null
  }
  const isDisplayMathSelection = firstDisplayMath !== null
  if (isDisplayMathSelection) {
    const dedicatedBlock = findDedicatedDisplayMathBlock(firstDisplayMath, bodyRoot)
    if (
      !dedicatedBlock ||
      firstBlock.element !== dedicatedBlock ||
      lastBlock.element !== dedicatedBlock
    ) {
      return null
    }
  }
  const isVirtualizedPreview =
    bodyRoot.hasAttribute('data-markdown-preview-incomplete') ||
    hasVirtualPreviewAncestorInBody(domRange.commonAncestorContainer, bodyRoot) ||
    hasVirtualPreviewAncestorInBody(edges.first, bodyRoot) ||
    hasVirtualPreviewAncestorInBody(edges.last, bodyRoot)

  const outerFirstBlock = readOutermostDomBlockBounds(edges.first, bodyRoot)
  const outerLastBlock = readOutermostDomBlockBounds(edges.last, bodyRoot)
  const virtualFirstBlockLines = isVirtualizedPreview
    ? readVirtualRowSourceLines(edges.first, bodyRoot)
    : null
  const virtualLastBlockLines = isVirtualizedPreview
    ? readVirtualRowSourceLines(edges.last, bodyRoot)
    : null
  const mdBlockStartLine = Math.min(firstBlock.startLine, lastBlock.startLine)
  const mdBlockEndLine = Math.max(firstBlock.endLine, lastBlock.endLine)

  return {
    domRange,
    bodyRoot,
    hasMarkdownBody,
    isVirtualizedPreview,
    isDisplayMathSelection,
    rawVisible,
    selectedVisibleText,
    normalizedNeedle,
    firstBlock,
    lastBlock,
    outerFirstBlock,
    outerLastBlock,
    virtualFirstBlockLines,
    virtualLastBlockLines,
    mdBlockStartLine,
    mdBlockEndLine
  }
}

export function collectDomTextInScope(
  scopeElement: HTMLElement,
  bodyRoot: HTMLElement,
  hasMarkdownBody: boolean,
  stopAt?: { readonly container: Node; readonly offset: number }
): string {
  if (stopAt && !scopeElement.contains(stopAt.container)) {
    return ''
  }
  const parts: string[] = []
  let reached = false

  const visit = (node: Node): void => {
    if (reached) {
      return
    }
    if (stopAt && node === stopAt.container) {
      if (node.nodeType === Node.TEXT_NODE) {
        parts.push((node.nodeValue ?? '').slice(0, stopAt.offset))
      } else if (node instanceof Element) {
        for (let index = 0; index < stopAt.offset && index < node.childNodes.length; index += 1) {
          visit(node.childNodes[index])
          if (reached) {
            break
          }
        }
      }
      reached = true
      return
    }
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push(node.nodeValue ?? '')
      return
    }
    if (!(node instanceof Element) || isPreviewChromeElement(bodyRoot, hasMarkdownBody, node)) {
      return
    }
    const isBoundaryTag = DOM_BLOCK_BOUNDARY_TAGS.has(node.tagName)
    if (isBoundaryTag && parts.length > 0) {
      parts.push(' ')
    }
    for (let index = 0; index < node.childNodes.length; index += 1) {
      visit(node.childNodes[index])
      if (reached) {
        break
      }
    }
    if (isBoundaryTag && !reached && parts.length > 0) {
      parts.push(' ')
    }
  }

  visit(scopeElement)
  return parts.join('')
}

export function anchorRectFromDomRange(
  domRange: Range,
  point?: { readonly x: number; readonly y: number } | null
): InlineChatAnchorRect {
  const bounds = domRange.getBoundingClientRect()
  const rects = [...domRange.getClientRects()].filter((item) => item.width > 0 || item.height > 0)
  const endRect = rects.at(-1) ?? bounds
  const hasBounds = bounds.width > 0 || bounds.height > 0
  return {
    top: hasBounds ? bounds.top : (point?.y ?? endRect.top),
    left: hasBounds ? bounds.left : (point?.x ?? endRect.left),
    width: Math.max(1, hasBounds ? bounds.width : endRect.width),
    height: Math.max(1, hasBounds ? bounds.height : endRect.height)
  }
}

/**
 * Lightweight hot-path preflight for floating bar offers: validates DOM selection, chrome/notice
 * and callout-title exclusions, virtualized block bounds, and UTF-8 limits with zero remark parsing.
 */
export function canOfferDomMarkdownPreviewInlineChatSelection(args: {
  readonly root: HTMLElement
  readonly content: string
}): boolean {
  return inspectDomMarkdownPreviewSelection(args.root, args.content) !== null
}
