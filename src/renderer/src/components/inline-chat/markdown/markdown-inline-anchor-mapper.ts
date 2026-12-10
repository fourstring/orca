import type { InlineChatLineRange } from '../../../../../shared/inline-chat/inline-chat-types'
import {
  alignMarkdownBlocksWithProseMirror,
  normalizeProseMirrorBlockKind,
  readProseMirrorTopLevelBlockDescriptors,
  type MarkdownBlockAlignmentPair,
  type MarkdownProseMirrorBlockAlignment,
  type ProseMirrorBlockDescriptor
} from './markdown-block-alignment'
import {
  extractMarkdownSourceBlocks,
  parseMarkdownSourceDocument,
  type MarkdownBlockKind,
  type MarkdownSourceBlock,
  type MarkdownSourceInput,
  type MarkdownSpecialBlockKind,
  type ParsedMarkdownSourceDocument
} from './markdown-source-ast-blocks'
import {
  buildNormalizedVisibleTextMap,
  lineColToOffset,
  normalizeInlineChatLineRange,
  normalizeMarkdownVisibleText,
  type MarkdownSpecialInlineKind,
  type MarkdownVisibleSegment
} from './markdown-source-coordinates'
import {
  combineBlockStreams,
  filterSegmentsToLineRange,
  findNormalizedOccurrenceIndex,
  resolveNeedleInBlockStream,
  sliceStreamToSourceOffsets,
  type ResolvedStreamRange
} from './markdown-visible-stream-matching'

export type MarkdownFallbackReason =
  | MarkdownSpecialBlockKind
  | MarkdownSpecialInlineKind
  | 'callout-header'
  | 'syntax-only'

export type MarkdownSourceAnchorProjection = {
  readonly mdBlockStartLine: number
  readonly mdBlockEndLine: number
  readonly blockIndices: readonly number[]
  readonly selectedVisibleText: string | null
  readonly visibleTextOccurrence: number | null
  readonly isSpecialRenderedBlock: boolean
  readonly specialBlockKind: MarkdownSpecialBlockKind | null
  readonly requiresBlockBorderFallback: boolean
  readonly fallbackReason: MarkdownFallbackReason | null
  readonly normalizedSourceRange: InlineChatLineRange
}

export type ResolveMarkdownVisibleSelectionInput = {
  readonly selectedVisibleText: string
  /** 0-based occurrence within the candidate block span; defaults to 0. */
  readonly visibleTextOccurrence?: number | null
  readonly mdBlockStartLine?: number | null
  readonly mdBlockEndLine?: number | null
  readonly blockIndex?: number | null
  /** When false (default), explicit block scopes never drift to unrelated blocks elsewhere in the document. */
  readonly allowDocumentFallback?: boolean
}

export type ResolvedMarkdownSourceRange = ResolvedStreamRange

export function projectSourceRangeToMarkdownAnchor(
  source: MarkdownSourceInput,
  range: InlineChatLineRange
): MarkdownSourceAnchorProjection | null {
  const doc = parseMarkdownSourceDocument(source)
  const normalizedRange = normalizeInlineChatLineRange(doc.lineIndex, range)
  if (!normalizedRange) {
    return null
  }
  const intersecting = doc.blocks.filter(
    (block) =>
      block.startLine <= normalizedRange.endLine && block.endLine >= normalizedRange.startLine
  )
  if (intersecting.length === 0) {
    return null
  }

  const mdBlockStartLine = intersecting[0].startLine
  const mdBlockEndLine = intersecting.at(-1)!.endLine
  const blockIndices = intersecting.map((block) => block.index)
  const specialBlock = intersecting.find((block) => block.isSpecialRenderedBlock)
  if (specialBlock) {
    return {
      mdBlockStartLine,
      mdBlockEndLine,
      blockIndices,
      selectedVisibleText: null,
      visibleTextOccurrence: null,
      isSpecialRenderedBlock: true,
      specialBlockKind: specialBlock.specialBlockKind,
      requiresBlockBorderFallback: true,
      fallbackReason: specialBlock.specialBlockKind,
      normalizedSourceRange: normalizedRange
    }
  }

  const selStartOffset = lineColToOffset(
    doc.lineIndex,
    normalizedRange.startLine,
    normalizedRange.startCol
  )
  const selEndOffset = lineColToOffset(
    doc.lineIndex,
    normalizedRange.endLine,
    normalizedRange.endCol
  )
  const stream = combineBlockStreams(intersecting)
  const {
    rawVisibleText,
    firstContentSourceStart,
    lastContentSourceEnd,
    overlappingSpecialInline
  } = sliceStreamToSourceOffsets(stream, selStartOffset, selEndOffset)

  if (overlappingSpecialInline) {
    return {
      mdBlockStartLine,
      mdBlockEndLine,
      blockIndices,
      selectedVisibleText: null,
      visibleTextOccurrence: null,
      isSpecialRenderedBlock: true,
      specialBlockKind: overlappingSpecialInline === 'inline-math' ? 'math' : 'footnote',
      requiresBlockBorderFallback: true,
      fallbackReason: overlappingSpecialInline,
      normalizedSourceRange: normalizedRange
    }
  }

  const normalizedSelected = normalizeMarkdownVisibleText(rawVisibleText)
  if (
    normalizedSelected.length === 0 ||
    firstContentSourceStart === null ||
    lastContentSourceEnd === null
  ) {
    const isCalloutHeader = intersecting.some(
      (block) =>
        block.calloutKind !== undefined &&
        ((normalizedRange.startLine <= block.startLine &&
          normalizedRange.endLine >= block.startLine) ||
          (block.segments.length > 0 && selEndOffset <= block.segments[0].sourceStart))
    )
    return {
      mdBlockStartLine,
      mdBlockEndLine,
      blockIndices,
      selectedVisibleText: null,
      visibleTextOccurrence: null,
      isSpecialRenderedBlock: false,
      specialBlockKind: null,
      requiresBlockBorderFallback: true,
      fallbackReason: isCalloutHeader ? 'callout-header' : 'syntax-only',
      normalizedSourceRange: normalizedRange
    }
  }

  const normalizedBlockMap = buildNormalizedVisibleTextMap(stream.visibleText, stream.segments)
  const visibleTextOccurrence = findNormalizedOccurrenceIndex(
    normalizedBlockMap.text,
    normalizedSelected,
    firstContentSourceStart,
    lastContentSourceEnd,
    normalizedBlockMap.chars
  )

  return {
    mdBlockStartLine,
    mdBlockEndLine,
    blockIndices,
    selectedVisibleText: rawVisibleText,
    visibleTextOccurrence,
    isSpecialRenderedBlock: false,
    specialBlockKind: null,
    requiresBlockBorderFallback: false,
    fallbackReason: null,
    normalizedSourceRange: normalizedRange
  }
}

export function resolveMarkdownVisibleSelectionToSourceRange(
  source: MarkdownSourceInput,
  input: ResolveMarkdownVisibleSelectionInput
): ResolvedMarkdownSourceRange | null {
  const normalizedNeedle = normalizeMarkdownVisibleText(input.selectedVisibleText)
  if (normalizedNeedle.length === 0) {
    return null
  }
  const targetOccurrence = Math.max(0, input.visibleTextOccurrence ?? 0)
  const doc = parseMarkdownSourceDocument(source)
  if (doc.blocks.length === 0) {
    return null
  }

  if (typeof input.blockIndex === 'number') {
    const targetBlock = doc.blocks[input.blockIndex]
    if (!targetBlock) {
      if (!input.allowDocumentFallback) {
        return null
      }
    } else {
      const scoped = resolveNeedleInBlockStream(
        doc,
        [targetBlock],
        combineBlockStreams([targetBlock]),
        normalizedNeedle,
        targetOccurrence,
        true
      )
      if (scoped || !input.allowDocumentFallback) {
        return scoped
      }
    }
  } else if (
    typeof input.mdBlockStartLine === 'number' ||
    typeof input.mdBlockEndLine === 'number'
  ) {
    const scopeStartLine = Math.max(1, input.mdBlockStartLine ?? input.mdBlockEndLine ?? 1)
    const scopeEndLine = Math.max(scopeStartLine, input.mdBlockEndLine ?? scopeStartLine)
    const overlapping = doc.blocks.filter(
      (block) => block.startLine <= scopeEndLine && block.endLine >= scopeStartLine
    )
    if (overlapping.length > 0) {
      const fullStream = combineBlockStreams(overlapping)
      const isNarrowerSubBlock =
        scopeStartLine > overlapping[0].startLine || scopeEndLine < overlapping.at(-1)!.endLine
      if (isNarrowerSubBlock) {
        const subStream = filterSegmentsToLineRange(
          doc.lineIndex,
          fullStream,
          scopeStartLine,
          scopeEndLine
        )
        const subMatch = resolveNeedleInBlockStream(
          doc,
          overlapping,
          subStream,
          normalizedNeedle,
          targetOccurrence,
          true,
          true
        )
        if (subMatch || !input.allowDocumentFallback) {
          return subMatch
        }
        const enclosingFallback = resolveNeedleInBlockStream(
          doc,
          overlapping,
          fullStream,
          normalizedNeedle,
          targetOccurrence,
          false
        )
        if (enclosingFallback) {
          return enclosingFallback
        }
      } else {
        const blockMatch = resolveNeedleInBlockStream(
          doc,
          overlapping,
          fullStream,
          normalizedNeedle,
          targetOccurrence,
          true
        )
        if (blockMatch || !input.allowDocumentFallback) {
          return blockMatch
        }
      }
    } else if (!input.allowDocumentFallback) {
      return null
    }
  }

  return resolveNeedleInBlockStream(
    doc,
    doc.blocks,
    combineBlockStreams(doc.blocks),
    normalizedNeedle,
    targetOccurrence,
    input.blockIndex == null && input.mdBlockStartLine == null && input.mdBlockEndLine == null
  )
}

export {
  alignMarkdownBlocksWithProseMirror,
  extractMarkdownSourceBlocks,
  normalizeMarkdownVisibleText,
  normalizeProseMirrorBlockKind,
  parseMarkdownSourceDocument,
  readProseMirrorTopLevelBlockDescriptors,
  type MarkdownBlockAlignmentPair,
  type MarkdownBlockKind,
  type MarkdownProseMirrorBlockAlignment,
  type MarkdownSourceBlock,
  type MarkdownSourceInput,
  type MarkdownSpecialBlockKind,
  type MarkdownVisibleSegment,
  type ParsedMarkdownSourceDocument,
  type ProseMirrorBlockDescriptor
}
