import { diffArrays } from 'diff'
import {
  canonicalAlignmentKey,
  itemsMatchForAlignment,
  matchUnmatchedHtmlWrapperRuns,
  type AlignmentBlockItem,
  type AlignmentIndexPair
} from './markdown-block-alignment-matching'
import {
  normalizeProseMirrorBlockKind,
  readProseMirrorTopLevelBlockDescriptors,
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

const ALIGNMENT_MAX_EDIT_LENGTH = 512

function alignMiddleWithUniqueLis(
  sourceMiddle: readonly AlignmentBlockItem[],
  pmMiddle: readonly AlignmentBlockItem[],
  prefixOffset: number
): AlignmentIndexPair[] {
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
    sourceItemIdx: prefixOffset + sIdx,
    pmItemIdx: prefixOffset + pIdx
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
    const normalizedText = normalizeMarkdownVisibleText(block.visibleText)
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

  const itemPairs: AlignmentIndexPair[] = []
  for (let idx = 0; idx < prefix; idx += 1) {
    itemPairs.push({ sourceItemIdx: idx, pmItemIdx: idx })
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
            itemPairs.push({
              sourceItemIdx: prefix + sCursor + offset,
              pmItemIdx: prefix + pCursor + offset
            })
          }
          sCursor += count
          pCursor += count
        }
      }
    } else {
      itemPairs.push(...alignMiddleWithUniqueLis(sourceMiddle, pmMiddle, prefix))
    }
  }

  for (let idx = 0; idx < suffix; idx += 1) {
    itemPairs.push({
      sourceItemIdx: sourceItems.length - suffix + idx,
      pmItemIdx: pmItems.length - suffix + idx
    })
  }

  const resolvedItemPairs = matchUnmatchedHtmlWrapperRuns(sourceItems, pmItems, itemPairs)
  const pairs: MarkdownBlockAlignmentPair[] = resolvedItemPairs.map(
    ({ sourceItemIdx, pmItemIdx }) => ({
      sourceBlockIndex: sourceItems[sourceItemIdx].originalIndex,
      pmBlockIndex: pmItems[pmItemIdx].originalIndex
    })
  )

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
