import { diffArrays } from 'diff'
import {
  readGitHubCalloutKind,
  type GitHubCalloutKind
} from '../../../../../shared/github/markdown/github-callouts'
import { extractHtmlBlockVisibleText } from './markdown-html-block-text'
import {
  normalizeProseMirrorBlockKind,
  readProseMirrorTopLevelBlockDescriptors,
  type NormalizedAlignmentKind,
  type ProseMirrorBlockDescriptor
} from './markdown-prosemirror-block-descriptors'
import type { MarkdownSourceBlock } from './markdown-source-ast-blocks'
import { normalizeMarkdownVisibleText } from './markdown-source-coordinates'

export type MarkdownBlockAlignmentPair = {
  readonly sourceBlockIndex: number
  readonly pmBlockIndex: number
}

export type MarkdownProseMirrorBlockAlignment = {
  readonly sourceToPm: readonly (number | null)[]
  readonly pmToSource: readonly (number | null)[]
  readonly pairs: readonly MarkdownBlockAlignmentPair[]
}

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

function stripRecognizedCalloutPrefix(
  text: string,
  expectedKind?: GitHubCalloutKind
): string | null {
  const match = CALLOUT_VISIBLE_PREFIX_RE.exec(text)
  const parsedKind = match ? readGitHubCalloutKind(match[1].toLowerCase()) : null
  if (!match || !parsedKind) {
    return null
  }
  if (expectedKind && parsedKind !== expectedKind) {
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
    const stripped = stripRecognizedCalloutPrefix(pmItem.normalizedText, sourceItem.calloutKind)
    if (stripped !== null && stripped === sourceItem.normalizedText) {
      return true
    }
  }
  return false
}

function canonicalAlignmentKey(item: AlignmentBlockItem): string {
  const canonicalKind = LIST_KINDS.has(item.kind) ? 'list' : item.kind
  const canonicalText =
    item.kind === 'blockquote'
      ? (stripRecognizedCalloutPrefix(item.normalizedText) ?? item.normalizedText)
      : item.normalizedText
  return `${canonicalKind}\0${canonicalText}`
}

function alignMiddleWithUniqueLis(
  sourceMiddle: readonly AlignmentBlockItem[],
  pmMiddle: readonly AlignmentBlockItem[]
): MarkdownBlockAlignmentPair[] {
  const sourceCounts = new Map<string, number>()
  for (const item of sourceMiddle) {
    const key = canonicalAlignmentKey(item)
    sourceCounts.set(key, (sourceCounts.get(key) ?? 0) + 1)
  }
  const pmUniqueIndex = new Map<string, number>()
  const pmCounts = new Map<string, number>()
  for (let idx = 0; idx < pmMiddle.length; idx += 1) {
    const key = canonicalAlignmentKey(pmMiddle[idx])
    pmCounts.set(key, (pmCounts.get(key) ?? 0) + 1)
    pmUniqueIndex.set(key, idx)
  }

  const candidates: { sIdx: number; pIdx: number }[] = []
  for (let sIdx = 0; sIdx < sourceMiddle.length; sIdx += 1) {
    const key = canonicalAlignmentKey(sourceMiddle[sIdx])
    if (sourceCounts.get(key) === 1 && pmCounts.get(key) === 1) {
      const pIdx = pmUniqueIndex.get(key)!
      if (itemsMatchForAlignment(sourceMiddle[sIdx], pmMiddle[pIdx])) {
        candidates.push({ sIdx, pIdx })
      }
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
    if (block.isSyntheticTrailingParagraph || block.isEmpty === true) {
      continue
    }
    const kind = normalizeProseMirrorBlockKind(block.kind)
    const rawVisible =
      kind === 'html' && block.visibleText.includes('<')
        ? extractHtmlBlockVisibleText(block.visibleText)
        : block.visibleText
    const normalizedText = normalizeMarkdownVisibleText(rawVisible)
    // Skip unflagged empty paragraphs (e.g. implicit trailing `<p>`); keep atom-only paragraphs (`isEmpty: false`).
    if (block.isEmpty !== false && kind === 'paragraph' && normalizedText.length === 0) {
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

export {
  normalizeProseMirrorBlockKind,
  readProseMirrorTopLevelBlockDescriptors,
  type ProseMirrorBlockDescriptor
}
