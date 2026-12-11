import {
  readGitHubCalloutKind,
  type GitHubCalloutKind
} from '../../../../../shared/github/markdown/github-callouts'
import type { NormalizedAlignmentKind } from './markdown-prosemirror-block-descriptors'
import { normalizeMarkdownVisibleText } from './markdown-source-coordinates'

export type AlignmentBlockItem = {
  readonly side: 'source' | 'pm'
  readonly originalIndex: number
  readonly kind: NormalizedAlignmentKind
  readonly headingLevel?: number
  readonly calloutKind?: GitHubCalloutKind
  readonly normalizedText: string
}

export type AlignmentIndexPair = {
  readonly sourceItemIdx: number
  readonly pmItemIdx: number
}

const LIST_KINDS = new Set<NormalizedAlignmentKind>(['bullet-list', 'ordered-list', 'task-list'])
const CALLOUT_VISIBLE_PREFIX_RE = /^\[!([a-z]+)\](?:\s+|$)/i
const FOOTNOTE_REF_RE = /\[\^[^\]\s]+\]/g
const FOOTNOTE_DEF_PREFIX_RE = /^\[\^[^\]\s]+\]:\s*/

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

function stripFootnoteReferences(text: string): string {
  return text.includes('[^')
    ? normalizeMarkdownVisibleText(text.replace(FOOTNOTE_REF_RE, ''))
    : text
}

function stripFootnoteDefinitionPrefix(text: string): string | null {
  const match = FOOTNOTE_DEF_PREFIX_RE.exec(text)
  return match ? text.slice(match[0].length) : null
}

function areAlignmentKindsCompatible(
  sourceKind: NormalizedAlignmentKind,
  pmKind: NormalizedAlignmentKind
): boolean {
  if (sourceKind === pmKind) {
    return true
  }
  if (sourceKind === 'footnote-definition' && pmKind === 'paragraph') {
    return true
  }
  return (
    (pmKind === 'list' && LIST_KINDS.has(sourceKind)) ||
    (sourceKind === 'list' && LIST_KINDS.has(pmKind))
  )
}

export function itemsMatchForAlignment(
  left: AlignmentBlockItem,
  right: AlignmentBlockItem
): boolean {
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
  if (sourceItem.kind === 'footnote-definition' && pmItem.kind === 'paragraph') {
    const strippedDef = stripFootnoteDefinitionPrefix(pmItem.normalizedText)
    if (strippedDef === null) {
      return false
    }
    return (
      sourceItem.normalizedText === strippedDef ||
      stripFootnoteReferences(sourceItem.normalizedText) === stripFootnoteReferences(strippedDef)
    )
  }
  if (sourceItem.normalizedText === pmItem.normalizedText) {
    return true
  }
  if (
    stripFootnoteReferences(sourceItem.normalizedText) ===
    stripFootnoteReferences(pmItem.normalizedText)
  ) {
    return true
  }
  // Rich Markdown keeps `[!NOTE]` inside blockquote text while remarkGitHubCallouts strips it.
  if (sourceItem.calloutKind) {
    const stripped = stripRecognizedCalloutPrefix(pmItem.normalizedText, sourceItem.calloutKind)
    if (
      stripped !== null &&
      (stripped === sourceItem.normalizedText ||
        stripFootnoteReferences(stripped) === stripFootnoteReferences(sourceItem.normalizedText))
    ) {
      return true
    }
  }
  return false
}

export function canonicalAlignmentKey(item: AlignmentBlockItem): string {
  if (item.kind === 'paragraph' && item.side === 'pm') {
    const strippedDef = stripFootnoteDefinitionPrefix(item.normalizedText)
    if (strippedDef !== null) {
      return `footnote-definition\0${stripFootnoteReferences(strippedDef)}`
    }
  }
  const canonicalKind = LIST_KINDS.has(item.kind) ? 'list' : item.kind
  const baseText =
    item.kind === 'blockquote'
      ? (stripRecognizedCalloutPrefix(item.normalizedText) ?? item.normalizedText)
      : item.normalizedText
  return `${canonicalKind}\0${stripFootnoteReferences(baseText)}`
}

/**
 * Align unmatched source HTML blocks against contiguous ProseMirror runs (`rawMarkdownHtmlBlock` +
 * inner paragraphs/blocks + closing `rawMarkdownHtmlBlock`) within each monotonic gap.
 */
export function matchUnmatchedHtmlWrapperRuns(
  sourceItems: readonly AlignmentBlockItem[],
  pmItems: readonly AlignmentBlockItem[],
  existingPairs: readonly AlignmentIndexPair[]
): AlignmentIndexPair[] {
  const result: AlignmentIndexPair[] = []
  let prevSource = -1
  let prevPm = -1

  const matchGap = (nextSource: number, nextPm: number): void => {
    let pmCursor = prevPm + 1
    for (let sIdx = prevSource + 1; sIdx < nextSource; sIdx += 1) {
      const sourceItem = sourceItems[sIdx]
      if (sourceItem.kind !== 'html' || sourceItem.normalizedText.length === 0) {
        continue
      }
      const target = stripFootnoteReferences(sourceItem.normalizedText)
      let matchedPmIdx = -1
      let matchedRunEnd = -1

      for (let runStart = pmCursor; runStart < nextPm && matchedPmIdx === -1; runStart += 1) {
        if (pmItems[runStart].kind !== 'html') {
          continue
        }
        const textParts: string[] = []
        let firstContentIdx = -1
        for (let runEnd = runStart; runEnd < nextPm; runEnd += 1) {
          const pmItem = pmItems[runEnd]
          if (pmItem.normalizedText.length > 0) {
            textParts.push(pmItem.normalizedText)
            if (firstContentIdx === -1) {
              firstContentIdx = runEnd
            }
          }
          const combined = stripFootnoteReferences(textParts.join(' '))
          if (combined.length > target.length) {
            break
          }
          if (combined === target && runEnd > runStart) {
            // Extend through a trailing closing-tag HTML block when present.
            let finalEnd = runEnd
            if (
              finalEnd + 1 < nextPm &&
              pmItems[finalEnd + 1].kind === 'html' &&
              pmItems[finalEnd + 1].normalizedText.length === 0
            ) {
              finalEnd += 1
            }
            matchedPmIdx = firstContentIdx !== -1 ? firstContentIdx : runStart
            matchedRunEnd = finalEnd
            break
          }
        }
      }

      if (matchedPmIdx !== -1) {
        result.push({ sourceItemIdx: sIdx, pmItemIdx: matchedPmIdx })
        pmCursor = matchedRunEnd + 1
      }
    }
  }

  for (const pair of existingPairs) {
    matchGap(pair.sourceItemIdx, pair.pmItemIdx)
    result.push(pair)
    prevSource = pair.sourceItemIdx
    prevPm = pair.pmItemIdx
  }
  matchGap(sourceItems.length, pmItems.length)
  return result
}
