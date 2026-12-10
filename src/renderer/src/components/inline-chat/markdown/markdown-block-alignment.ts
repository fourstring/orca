import type { Editor } from '@tiptap/core'
import { diffArrays } from 'diff'
import type { GitHubCalloutKind } from '../../../../../shared/github/markdown/github-callouts'
import { getRichMarkdownVisibleText } from '../../editor/rich-markdown/review/rich-markdown-visible-text-map'
import { getRichMarkdownSerializationDocument } from '../../editor/rich-markdown/schema/rich-markdown-trailing-paragraph'
import type { MarkdownBlockKind, MarkdownSourceBlock } from './markdown-source-ast-blocks'
import { normalizeMarkdownVisibleText } from './markdown-source-coordinates'

export type ProseMirrorBlockDescriptor = {
  /** ProseMirror node type name (e.g. 'paragraph', 'heading', 'codeBlock', 'bulletList') or MarkdownBlockKind. */
  readonly kind: string
  /** Rendered visible text of the top-level ProseMirror block. */
  readonly visibleText: string
  readonly headingLevel?: number
  /** True when the block is the synthetic trailing empty `<p>` from RichMarkdownTrailingParagraph. */
  readonly isSyntheticTrailingParagraph?: boolean
}

export type MarkdownBlockAlignmentPair = {
  readonly sourceBlockIndex: number
  readonly pmBlockIndex: number
}

export type MarkdownProseMirrorBlockAlignment = {
  readonly sourceToPm: readonly (number | null)[]
  readonly pmToSource: readonly (number | null)[]
  readonly pairs: readonly MarkdownBlockAlignmentPair[]
}

type NormalizedAlignmentKind = MarkdownBlockKind | 'list' | 'unknown'

type AlignmentBlockItem = {
  readonly side: 'source' | 'pm'
  readonly originalIndex: number
  readonly kind: NormalizedAlignmentKind
  readonly headingLevel?: number
  readonly calloutKind?: GitHubCalloutKind
  readonly normalizedText: string
}

const LIST_KINDS = new Set<NormalizedAlignmentKind>(['bullet-list', 'ordered-list', 'task-list'])
const CALLOUT_VISIBLE_PREFIX_RE = /^\[!([a-z]+)\](?:\s+|$)/i
const ALIGNMENT_MAX_EDIT_LENGTH = 512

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

export function readProseMirrorTopLevelBlockDescriptors(
  editor: Editor
): ProseMirrorBlockDescriptor[] {
  const fullDoc = editor.state.doc
  const serializationDoc = getRichMarkdownSerializationDocument(editor)
  const descriptors: ProseMirrorBlockDescriptor[] = []
  fullDoc.forEach((child, _offset, index) => {
    const rawLevel = child.attrs?.level
    descriptors.push({
      kind: child.type.name,
      visibleText: getRichMarkdownVisibleText(child),
      ...(typeof rawLevel === 'number' ? { headingLevel: rawLevel } : {}),
      ...(index >= serializationDoc.childCount ? { isSyntheticTrailingParagraph: true } : {})
    })
  })
  return descriptors
}

function areAlignmentKindsCompatible(
  sourceKind: NormalizedAlignmentKind,
  pmKind: NormalizedAlignmentKind
): boolean {
  if (sourceKind === pmKind) {
    return true
  }
  return (
    (pmKind === 'list' && LIST_KINDS.has(sourceKind)) ||
    (sourceKind === 'list' && LIST_KINDS.has(pmKind))
  )
}

function stripMatchingCalloutPrefix(text: string, expectedKind: GitHubCalloutKind): string | null {
  const match = CALLOUT_VISIBLE_PREFIX_RE.exec(text)
  if (!match || match[1].toLowerCase() !== expectedKind) {
    return null
  }
  return text.slice(match[0].length)
}

function itemsMatchForAlignment(left: AlignmentBlockItem, right: AlignmentBlockItem): boolean {
  const sourceItem = left.side === 'source' ? left : right
  const pmItem = left.side === 'source' ? right : left
  if (!areAlignmentKindsCompatible(sourceItem.kind, pmItem.kind)) {
    return false
  }
  if (
    sourceItem.kind === 'heading' &&
    sourceItem.headingLevel !== undefined &&
    pmItem.headingLevel !== undefined &&
    sourceItem.headingLevel !== pmItem.headingLevel
  ) {
    return false
  }
  if (sourceItem.normalizedText === pmItem.normalizedText) {
    return true
  }
  // Rich Markdown keeps `[!NOTE]` inside blockquote text while remarkGitHubCallouts strips it.
  if (sourceItem.calloutKind) {
    const stripped = stripMatchingCalloutPrefix(pmItem.normalizedText, sourceItem.calloutKind)
    if (stripped !== null && stripped === sourceItem.normalizedText) {
      return true
    }
  }
  return false
}

function alignmentKey(item: AlignmentBlockItem): string {
  return `${item.kind}\0${item.headingLevel ?? ''}\0${item.normalizedText}`
}

function alignMiddleWithUniqueLis(
  sourceMiddle: readonly AlignmentBlockItem[],
  pmMiddle: readonly AlignmentBlockItem[]
): MarkdownBlockAlignmentPair[] {
  const sourceCounts = new Map<string, number>()
  for (const item of sourceMiddle) {
    const key = alignmentKey(item)
    sourceCounts.set(key, (sourceCounts.get(key) ?? 0) + 1)
  }
  const pmUniqueIndex = new Map<string, number>()
  const pmCounts = new Map<string, number>()
  for (let idx = 0; idx < pmMiddle.length; idx += 1) {
    const key = alignmentKey(pmMiddle[idx])
    pmCounts.set(key, (pmCounts.get(key) ?? 0) + 1)
    pmUniqueIndex.set(key, idx)
  }

  const candidates: { sIdx: number; pIdx: number }[] = []
  for (let sIdx = 0; sIdx < sourceMiddle.length; sIdx += 1) {
    const key = alignmentKey(sourceMiddle[sIdx])
    if (sourceCounts.get(key) === 1 && pmCounts.get(key) === 1) {
      candidates.push({ sIdx, pIdx: pmUniqueIndex.get(key)! })
    }
  }
  if (candidates.length === 0) {
    return []
  }

  const tails: number[] = []
  const prev = Array.from({ length: candidates.length }, () => -1)
  for (let i = 0; i < candidates.length; i += 1) {
    let low = 0
    let high = tails.length
    while (low < high) {
      const mid = (low + high) >> 1
      if (candidates[tails[mid]].pIdx < candidates[i].pIdx) {
        low = mid + 1
      } else {
        high = mid
      }
    }
    if (low > 0) {
      prev[i] = tails[low - 1]
    }
    tails[low] = i
  }

  const lis: { sIdx: number; pIdx: number }[] = []
  let cursor = tails.at(-1) ?? -1
  while (cursor !== -1) {
    lis.push(candidates[cursor])
    cursor = prev[cursor]
  }
  return lis.toReversed().map(({ sIdx, pIdx }) => ({
    sourceBlockIndex: sourceMiddle[sIdx].originalIndex,
    pmBlockIndex: pmMiddle[pIdx].originalIndex
  }))
}

export function alignMarkdownBlocksWithProseMirror(
  sourceBlocks: readonly MarkdownSourceBlock[],
  pmBlocks: readonly ProseMirrorBlockDescriptor[]
): MarkdownProseMirrorBlockAlignment {
  const sourceToPm: (number | null)[] = Array.from({ length: sourceBlocks.length }, () => null)
  const pmToSource: (number | null)[] = Array.from({ length: pmBlocks.length }, () => null)

  const sourceItems: AlignmentBlockItem[] = sourceBlocks.map((block, index) => ({
    side: 'source',
    originalIndex: index,
    kind: block.kind,
    ...(block.headingLevel !== undefined ? { headingLevel: block.headingLevel } : {}),
    ...(block.calloutKind ? { calloutKind: block.calloutKind } : {}),
    normalizedText: block.normalizedVisibleText
  }))

  const pmItems: AlignmentBlockItem[] = []
  for (let index = 0; index < pmBlocks.length; index += 1) {
    const block = pmBlocks[index]
    if (block.isSyntheticTrailingParagraph) {
      continue
    }
    const kind = normalizeProseMirrorBlockKind(block.kind)
    const normalizedText = normalizeMarkdownVisibleText(block.visibleText)
    // Empty paragraphs never exist in rendered Markdown AST; skip to prevent trailing `<p>` drift.
    if (kind === 'paragraph' && normalizedText.length === 0) {
      continue
    }
    pmItems.push({
      side: 'pm',
      originalIndex: index,
      kind,
      ...(block.headingLevel !== undefined ? { headingLevel: block.headingLevel } : {}),
      normalizedText
    })
  }

  let prefix = 0
  while (
    prefix < sourceItems.length &&
    prefix < pmItems.length &&
    itemsMatchForAlignment(sourceItems[prefix], pmItems[prefix])
  ) {
    prefix += 1
  }

  let suffix = 0
  while (
    suffix < sourceItems.length - prefix &&
    suffix < pmItems.length - prefix &&
    itemsMatchForAlignment(
      sourceItems[sourceItems.length - 1 - suffix],
      pmItems[pmItems.length - 1 - suffix]
    )
  ) {
    suffix += 1
  }

  const pairs: MarkdownBlockAlignmentPair[] = []
  for (let idx = 0; idx < prefix; idx += 1) {
    pairs.push({
      sourceBlockIndex: sourceItems[idx].originalIndex,
      pmBlockIndex: pmItems[idx].originalIndex
    })
  }

  const sourceMiddle = sourceItems.slice(prefix, sourceItems.length - suffix)
  const pmMiddle = pmItems.slice(prefix, pmItems.length - suffix)

  if (sourceMiddle.length > 0 && pmMiddle.length > 0) {
    const diff = diffArrays(sourceMiddle, pmMiddle, {
      comparator: itemsMatchForAlignment,
      maxEditLength: ALIGNMENT_MAX_EDIT_LENGTH
    })
    if (diff) {
      let sCursor = 0
      let pCursor = 0
      for (const change of diff) {
        const count = change.count ?? change.value.length
        if (change.added) {
          pCursor += count
        } else if (change.removed) {
          sCursor += count
        } else {
          for (let offset = 0; offset < count; offset += 1) {
            pairs.push({
              sourceBlockIndex: sourceMiddle[sCursor + offset].originalIndex,
              pmBlockIndex: pmMiddle[pCursor + offset].originalIndex
            })
          }
          sCursor += count
          pCursor += count
        }
      }
    } else {
      pairs.push(...alignMiddleWithUniqueLis(sourceMiddle, pmMiddle))
    }
  }

  for (let idx = 0; idx < suffix; idx += 1) {
    const sourceItem = sourceItems[sourceItems.length - suffix + idx]
    const pmItem = pmItems[pmItems.length - suffix + idx]
    pairs.push({
      sourceBlockIndex: sourceItem.originalIndex,
      pmBlockIndex: pmItem.originalIndex
    })
  }

  for (const pair of pairs) {
    sourceToPm[pair.sourceBlockIndex] = pair.pmBlockIndex
    pmToSource[pair.pmBlockIndex] = pair.sourceBlockIndex
  }

  return { sourceToPm, pmToSource, pairs }
}
