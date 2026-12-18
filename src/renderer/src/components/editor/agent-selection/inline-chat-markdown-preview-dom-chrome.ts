import { hasNonWhitespaceText } from './inline-chat-monaco-range-preflight'

const IGNORED_PREVIEW_UI_SELECTOR = [
  '[data-orca-export-hide]',
  '[data-markdown-preview-non-source]',
  '.markdown-annotation-controls',
  '.markdown-annotation-composer',
  '.markdown-annotation-card',
  '.markdown-annotation-note-stack',
  '.code-block-copy-btn',
  '.markdown-review-toolbar',
  '.markdown-preview-search'
].join(', ')

const NON_DEDICATED_DISPLAY_MATH_ANCESTOR_TAGS = new Set(
  'ARTICLE ASIDE BLOCKQUOTE DD DETAILS DL DT H1 H2 H3 H4 H5 H6 LI OL P SECTION SUMMARY TABLE TBODY TD TFOOT TH THEAD TR UL'.split(
    ' '
  )
)

export function parsePreviewSourceLineRange(
  startRaw: string | undefined,
  endRaw: string | undefined
): { readonly startLine: number; readonly endLine: number } | null {
  const startLine = Number(startRaw)
  const endLine = Number(endRaw)
  if (
    !Number.isInteger(startLine) ||
    startLine < 1 ||
    !Number.isInteger(endLine) ||
    endLine < startLine
  ) {
    return null
  }
  return { startLine, endLine }
}

function hasSourceLineBoundsInSubtreeOrSelf(element: Element): boolean {
  return (
    element.hasAttribute('data-source-line') || element.querySelector('[data-source-line]') !== null
  )
}

/** MarkdownGitHubCallout renders its generated title as the first child of `[data-callout]`. */
export function isGeneratedCalloutTitleElement(element: Element): boolean {
  const parent = element.parentElement
  if (!parent || !parent.hasAttribute('data-callout')) {
    return false
  }
  return parent.firstElementChild === element && !hasSourceLineBoundsInSubtreeOrSelf(element)
}

/** Hidden KaTeX MathML/TeX annotation duplicates text already rendered in `.katex-html`. */
export function isHiddenKatexMathMlElement(element: Element): boolean {
  if (element.classList.contains('katex-mathml')) {
    return true
  }
  const tag = element.tagName.toLowerCase()
  return tag === 'annotation' || tag === 'annotation-xml'
}

/** Inline KaTeX (`$x$`) renders `.katex` outside `.katex-display`; display math needs dedicated bounds. */
export function isGeneratedInlineMathElement(element: Element): boolean {
  return (
    (element.classList.contains('katex') || element.classList.contains('katex-error')) &&
    element.closest('.katex-display') === null
  )
}

export function findEnclosingDisplayMathElement(
  node: Node,
  bodyRoot: HTMLElement
): HTMLElement | null {
  const hostElement = node instanceof Element ? node : node.parentElement
  const displayMath = hostElement?.closest<HTMLElement>('.katex-display') ?? null
  return displayMath && bodyRoot.contains(displayMath) ? displayMath : null
}

function isBroadDisplayMathAncestor(element: Element): boolean {
  return (
    NON_DEDICATED_DISPLAY_MATH_ANCESTOR_TAGS.has(element.tagName) ||
    element.hasAttribute('data-callout')
  )
}

/**
 * Return the dedicated `[data-source-line][data-source-end-line]` wrapper scoping solely this
 * display formula, or `null` when bounds are missing or belong to a broader multi-block ancestor.
 */
export function findDedicatedDisplayMathBlock(
  katexDisplay: Element,
  bodyRoot: HTMLElement
): HTMLElement | null {
  const block = katexDisplay.closest<HTMLElement>('[data-source-line][data-source-end-line]')
  if (
    !block ||
    block === bodyRoot ||
    !bodyRoot.contains(block) ||
    isBroadDisplayMathAncestor(block) ||
    !parsePreviewSourceLineRange(block.dataset.sourceLine, block.dataset.sourceEndLine)
  ) {
    return null
  }
  let current: Element = katexDisplay
  while (current !== block) {
    const parent = current.parentElement
    if (!parent || isBroadDisplayMathAncestor(parent)) {
      return null
    }
    for (let sibling = parent.firstChild; sibling; sibling = sibling.nextSibling) {
      if (sibling === current) {
        continue
      }
      if (sibling.nodeType === Node.TEXT_NODE) {
        if (hasNonWhitespaceText(sibling.nodeValue ?? '')) {
          return null
        }
        continue
      }
      if (
        sibling instanceof Element &&
        (!sibling.matches(IGNORED_PREVIEW_UI_SELECTOR) ||
          hasSourceLineBoundsInSubtreeOrSelf(sibling))
      ) {
        return null
      }
    }
    current = parent
  }
  return block
}

function isUnverifiedDisplayMathElement(bodyRoot: HTMLElement, element: Element): boolean {
  return (
    element.classList.contains('katex-display') &&
    findDedicatedDisplayMathBlock(element, bodyRoot) === null
  )
}

/** GFM footnote references (`[^n]`) render `<sup><a data-footnote-ref>1</a></sup>` and backrefs. */
export function isGeneratedFootnoteMarkerElement(element: Element): boolean {
  if (element.matches('a[data-footnote-ref], a[data-footnote-backref]')) {
    return true
  }
  return (
    element.tagName === 'SUP' &&
    !hasSourceLineBoundsInSubtreeOrSelf(element) &&
    element.querySelector(':scope > a[data-footnote-ref]') !== null
  )
}

export function isGeneratedInlineMarkerElement(element: Element): boolean {
  return isGeneratedInlineMathElement(element) || isGeneratedFootnoteMarkerElement(element)
}

function isUnmarkedNoticeElement(
  bodyRoot: HTMLElement,
  hasMarkdownBody: boolean,
  element: Element
): boolean {
  const role = element.getAttribute('role')
  const isCandidateNotice =
    role === 'alert' ||
    role === 'status' ||
    (hasMarkdownBody &&
      element.parentElement === bodyRoot &&
      ((element.tagName === 'DIV' && element.classList.contains('bg-muted/40')) ||
        (element.tagName === 'P' && element.classList.contains('text-muted-foreground')))) ||
    (element.tagName === 'P' &&
      element.classList.contains('text-muted-foreground') &&
      element.closest('[data-markdown-virtual-preview], [data-preview-block-index]') !== null)
  return isCandidateNotice && !hasSourceLineBoundsInSubtreeOrSelf(element)
}

/** Elements skipped in DOM text collection and excluded when an endpoint lands inside them. */
export function isPreviewChromeElement(
  bodyRoot: HTMLElement,
  hasMarkdownBody: boolean,
  element: Element
): boolean {
  return (
    element.matches(IGNORED_PREVIEW_UI_SELECTOR) ||
    isGeneratedCalloutTitleElement(element) ||
    isGeneratedInlineMarkerElement(element) ||
    isHiddenKatexMathMlElement(element) ||
    isUnverifiedDisplayMathElement(bodyRoot, element) ||
    isUnmarkedNoticeElement(bodyRoot, hasMarkdownBody, element)
  )
}

/** Non-source notices, unloaded virtual rows, generated callout titles, inline/display math, and footnote markers unsafe in interiors. */
function isUnsafeInteriorPreviewElement(
  bodyRoot: HTMLElement,
  hasMarkdownBody: boolean,
  element: Element
): boolean {
  if (
    element.hasAttribute('data-preview-block-index') &&
    !element.hasAttribute('data-preview-block-loaded') &&
    !hasSourceLineBoundsInSubtreeOrSelf(element)
  ) {
    return true
  }
  return (
    element.hasAttribute('data-markdown-preview-non-source') ||
    element.classList.contains('katex-display') ||
    isHiddenKatexMathMlElement(element) ||
    isGeneratedCalloutTitleElement(element) ||
    isGeneratedInlineMarkerElement(element) ||
    isUnmarkedNoticeElement(bodyRoot, hasMarkdownBody, element)
  )
}

export function isNodeInsidePreviewChrome(
  bodyRoot: HTMLElement,
  hasMarkdownBody: boolean,
  node: Node
): boolean {
  let current: Element | null = node instanceof Element ? node : node.parentElement
  while (current && current !== bodyRoot) {
    if (isPreviewChromeElement(bodyRoot, hasMarkdownBody, current)) {
      return true
    }
    current = current.parentElement
  }
  return false
}

function doesRangeStrictlyIntersectElement(domRange: Range, element: Element): boolean {
  if (typeof domRange.intersectsNode === 'function') {
    return domRange.intersectsNode(element)
  }
  const doc = element.ownerDocument
  if (!doc) {
    return false
  }
  const probe = doc.createRange()
  probe.selectNode(element)
  return (
    domRange.compareBoundaryPoints(Range.START_TO_END, probe) > 0 &&
    domRange.compareBoundaryPoints(Range.END_TO_START, probe) < 0
  )
}

function directChildOf(container: Element, descendant: Node): Node | null {
  let current: Node | null = descendant
  while (current && current.parentNode !== container) {
    current = current.parentNode
  }
  return current
}

/**
 * Reject any selection intersecting non-source notices, generated callout titles, or generated
 * inline KaTeX/footnote markers — including interior nodes neither endpoint touches — while
 * walking only the direct sibling slice spanned by `domRange` (no full-document scans).
 */
export function rangeIntersectsUnsafePreviewContent(
  domRange: Range,
  bodyRoot: HTMLElement,
  hasMarkdownBody: boolean,
  edges: { readonly first: Node; readonly last: Node }
): boolean {
  const scope =
    domRange.commonAncestorContainer instanceof Element
      ? domRange.commonAncestorContainer
      : domRange.commonAncestorContainer.parentElement
  if (!scope || !bodyRoot.contains(scope)) {
    return false
  }
  const enclosingCallout = scope.closest('[data-callout]')
  if (enclosingCallout && bodyRoot.contains(enclosingCallout)) {
    const title = enclosingCallout.firstElementChild
    if (
      title &&
      isGeneratedCalloutTitleElement(title) &&
      (title.contains(edges.first) ||
        title.contains(edges.last) ||
        doesRangeStrictlyIntersectElement(domRange, title))
    ) {
      return true
    }
  }
  if (!(domRange.commonAncestorContainer instanceof Element)) {
    return false
  }

  const container = domRange.commonAncestorContainer
  const startNode =
    domRange.startContainer === container
      ? (container.childNodes[domRange.startOffset] ?? null)
      : directChildOf(container, domRange.startContainer)
  const endNode =
    domRange.endContainer === container
      ? domRange.endOffset > 0
        ? (container.childNodes[domRange.endOffset - 1] ?? null)
        : null
      : directChildOf(container, domRange.endContainer)
  if (!startNode || !endNode) {
    return false
  }

  const inspectSubtree = (element: Element): boolean => {
    if (!doesRangeStrictlyIntersectElement(domRange, element)) {
      return false
    }
    if (isUnsafeInteriorPreviewElement(bodyRoot, hasMarkdownBody, element)) {
      return true
    }
    for (let child = element.firstElementChild; child; child = child.nextElementSibling) {
      if (inspectSubtree(child)) {
        return true
      }
    }
    return false
  }

  let current: Node | null = startNode
  while (current) {
    if (current instanceof Element && inspectSubtree(current)) {
      return true
    }
    if (current === endNode) {
      break
    }
    current = current.nextSibling
  }
  return false
}
