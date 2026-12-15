import { useLayoutEffect, useState, type RefObject } from 'react'
import { splitNormalizedLines } from '../../../../../shared/inline-chat/git-hunk-line-mapper'
import type { InlineChatLineRange } from '../../../../../shared/inline-chat/inline-chat-types'
import {
  createDomTextSearchHighlights,
  findDomTextSearchRanges,
  type DomTextSearchInstance
} from '@/lib/text-search/dom-text-search-highlights'
import {
  isPreviewChromeElement,
  parsePreviewSourceLineRange
} from '../../editor/agent-selection/inline-chat-markdown-preview-dom-chrome'
import type { DomBlockBounds } from '../../editor/agent-selection/inline-chat-markdown-preview-dom-inspection'
import { createMarkdownPreviewBlockReveal } from '../../editor/markdown-preview/viewport/VirtualMarkdownPreviewBody'
import type { VirtualMarkdownPreviewNavigation } from '../../editor/markdown-preview/viewport/use-markdown-preview-navigation'
import { getInlineChatRevealRange } from '../inline-chat-reveal-contract'
import {
  normalizeMarkdownVisibleText,
  parseMarkdownSourceDocument,
  projectSourceRangeToMarkdownAnchor,
  type ParsedMarkdownSourceDocument
} from '../markdown/markdown-inline-anchor-mapper'
import { buildNormalizedVisibleTextMap } from '../markdown/markdown-source-coordinates'
import {
  scopeVisibleOccurrence,
  findNthNormalizedOccurrence
} from '../markdown/markdown-visible-stream-matching'
import {
  addMarkdownBadge,
  mountMarkdownBadges,
  registerMarkdownReveal,
  useMarkdownRail,
  type MarkdownBadgeGroups,
  type MarkdownRail
} from '../markdown/rail'

const highlights = createDomTextSearchHighlights({
  match: 'orca-inline-chat',
  active: 'orca-inline-chat-active'
})

function blocksIn(body: HTMLElement, doc: ParsedMarkdownSourceDocument | null) {
  const blocks: DomBlockBounds[] = []
  for (const element of body.querySelectorAll<HTMLElement>(
    '[data-source-line],[data-preview-block-loaded]'
  )) {
    const data = element.dataset
    const bounds = parsePreviewSourceLineRange(
      data.sourceLine ?? data.previewBlockSourceLine,
      data.sourceEndLine ?? data.previewBlockSourceEndLine ?? data.sourceLine
    )
    if (bounds) {
      blocks.push({ element, ...bounds })
    }
  }
  if (doc) {
    for (const [kind, selector] of [
      ['math', '.katex-display'],
      ['mermaid', '.code-block-wrapper-diagram'],
      ['thematic-break', 'hr']
    ] as const) {
      const source = doc.blocks.filter((block) => block.specialBlockKind === kind)
      const rendered = body.querySelectorAll<HTMLElement>(selector)
      if (source.length === rendered.length) {
        rendered.forEach((element, index) => {
          const { startLine, endLine } = source[index]
          if (!element.closest('[data-source-line]')) {
            blocks.push({ element, startLine, endLine })
          }
        })
      }
    }
  }
  return blocks.sort(
    (left, right) => left.startLine - right.startLine || left.endLine - right.endLine
  )
}

function domRange(block: HTMLElement, expected: string, needle: string, occurrence: number) {
  if (
    block.childNodes.length === 1 &&
    block.firstChild instanceof Text &&
    block.textContent === expected &&
    occurrence === 0
  ) {
    const first = findDomTextSearchRanges(block, needle)[0]
    if (first && first.toString() === needle) {
      return first
    }
  }
  const nodes: { node: Text; start: number }[] = []
  let text = ''
  const visit = (node: Node) => {
    if (node instanceof Text) {
      nodes.push({ node, start: text.length })
      text += node.data
    } else if (node instanceof HTMLElement && !isPreviewChromeElement(block, true, node)) {
      const boundary = node.matches('br,p,li,tr,th,td,div,pre,blockquote')
      text += boundary ? '\n' : ''
      node.childNodes.forEach(visit)
      text += boundary ? '\n' : ''
    }
  }
  block.childNodes.forEach(visit)
  const map = buildNormalizedVisibleTextMap(text)
  if (map.text !== expected) {
    return null
  }
  const index = findNthNormalizedOccurrence(map.text, needle, occurrence)
  if (index < 0) {
    return null
  }
  const start = map.chars[index].sourceStart
  const end = map.chars[index + needle.length - 1].sourceEnd
  const first = nodes.findLast((entry) => entry.start <= start)
  const last = nodes.findLast((entry) => entry.start < end)
  if (!first || !last) {
    return null
  }
  const range = block.ownerDocument.createRange()
  range.setStart(first.node, start - first.start)
  range.setEnd(last.node, end - last.start)
  return range
}

function projectBlock(
  lines: string[],
  doc: ParsedMarkdownSourceDocument | null,
  block: DomBlockBounds,
  range: InlineChatLineRange,
  selected: string | null
) {
  if (typeof Highlight !== 'function' || typeof CSS === 'undefined' || !CSS.highlights) {
    return null
  }
  const { startLine, endLine, element } = block
  const offset = doc ? 0 : startLine - 1
  if (!doc && endLine - startLine > 400) {
    return null
  }
  const slice = doc ? '' : lines.slice(offset, endLine).join('\n')
  if (slice.length > 256000) {
    return null
  }
  const source = doc ?? parseMarkdownSourceDocument(slice)
  const start = Math.max(startLine, range.startLine) - offset
  const end = Math.min(endLine, range.endLine) - offset
  const projection = projectSourceRangeToMarkdownAnchor(source, {
    startLine: start,
    startCol: range.startLine >= startLine ? range.startCol : 1,
    endLine: end,
    endCol: range.endLine <= endLine ? range.endCol : (lines[endLine - 1]?.length ?? 0) + 1
  })
  if (!projection?.selectedVisibleText) {
    return null
  }
  const needle = normalizeMarkdownVisibleText(projection.selectedVisibleText)
  if (
    selected &&
    range.startLine >= startLine &&
    range.endLine <= endLine &&
    normalizeMarkdownVisibleText(selected) !== needle
  ) {
    return null
  }
  const scope = scopeVisibleOccurrence(
    source,
    startLine - offset,
    endLine - offset,
    projection.normalizedSourceRange,
    needle
  )
  return domRange(element, scope.text, needle, scope.occurrence)
}

export function installMarkdownPreviewAnchors(
  root: HTMLElement,
  body: HTMLElement,
  source: string,
  rail: MarkdownRail,
  navigation: RefObject<VirtualMarkdownPreviewNavigation | null>,
  sharedReveal?: ReturnType<typeof createMarkdownPreviewBlockReveal>
) {
  const reveal = sharedReveal ?? createMarkdownPreviewBlockReveal()
  const lines = splitNormalizedLines(source)
  const doc = navigation.current ? null : parseMarkdownSourceDocument(source)
  const instance: DomTextSearchInstance = {}
  const activeInstances: DomTextSearchInstance[] = []
  const borders = new Set<HTMLElement>()
  let removeBadges: (() => void) | undefined
  const targets = new Map<string, HTMLElement>()
  const clear = () => {
    removeBadges?.()
    for (const element of borders) {
      delete element.dataset.inlineChatBlockAnchor
    }
    borders.clear()
    targets.clear()
    for (const owner of activeInstances) {
      highlights.clear(owner)
    }
    activeInstances.length = 0
  }
  const paint = () => {
    clear()
    const blocks = blocksIn(body, doc)
    const groups: MarkdownBadgeGroups = new Map()
    const ranges: Range[] = []
    for (const anchor of rail.anchors) {
      const range = getInlineChatRevealRange(anchor)
      const active = anchor.anchorId === rail.activeAnchorId
      const overlaps = blocks.filter(
        (block) => block.startLine <= range.endLine && block.endLine >= range.startLine
      )
      for (const block of overlaps) {
        const { element } = block
        if (overlaps.some((other) => other !== block && element.contains(other.element))) {
          continue
        }
        const inline = projectBlock(lines, doc, block, range, anchor.selectedVisibleText)
        if (inline) {
          if (active) {
            const owner = {}
            activeInstances.push(owner)
            highlights.setActive(owner, inline)
          } else {
            ranges.push(inline)
          }
        } else {
          if (active || !borders.has(element)) {
            element.dataset.inlineChatBlockAnchor = active ? 'active' : 'anchored'
          }
          borders.add(element)
        }
        if (!targets.has(anchor.anchorId)) {
          targets.set(anchor.anchorId, element)
          addMarkdownBadge(groups, element, anchor)
        }
      }
    }
    highlights.setMatches(instance, ranges)
    removeBadges = mountMarkdownBadges(root, groups, rail)
    reveal.mounted(targets)
  }
  const observer = new MutationObserver(paint)
  observer.observe(body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: [
      'data-source-line',
      'data-source-end-line',
      'data-preview-block-loaded',
      'data-preview-block-source-line',
      'data-preview-block-source-end-line',
      'style'
    ]
  })
  paint()
  const dispose = registerMarkdownReveal(rail, ({ anchor, range }) =>
    reveal.reveal(
      anchor.anchorId,
      targets.get(anchor.anchorId),
      range.startLine,
      navigation.current
    )
  )
  return () => {
    if (!sharedReveal) {
      reveal.cancel()
    }
    dispose()
    observer.disconnect()
    clear()
    highlights.clear(instance)
  }
}

export function useMarkdownPreviewInlineChatAnchors(
  input: Parameters<typeof useMarkdownRail>[0],
  rootRef: RefObject<HTMLElement | null>,
  bodyRef: RefObject<HTMLElement | null>,
  navigation: RefObject<VirtualMarkdownPreviewNavigation | null>
) {
  const rail = useMarkdownRail(input)
  const { liveText } = input
  const [reveal] = useState(createMarkdownPreviewBlockReveal)
  useLayoutEffect(
    () => reveal.cancel,
    [reveal, liveText, rail.fileId, rail.viewStateId, rail.anchors]
  )
  useLayoutEffect(() => {
    const root = rootRef.current
    const body = bodyRef.current
    if (!root || !body || !rail.anchors.length) {
      return
    }
    return installMarkdownPreviewAnchors(root, body, liveText, rail, navigation, reveal)
  }, [rootRef, bodyRef, navigation, rail, liveText, reveal])
}
