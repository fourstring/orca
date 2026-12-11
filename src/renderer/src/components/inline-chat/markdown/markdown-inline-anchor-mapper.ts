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
import { findCalloutHeaderLine } from './markdown-source-line-prefixes'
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

function buildBlockFallbackProjection(
  intersecting: readonly MarkdownSourceBlock[],
  normalizedRange: InlineChatLineRange,
  isSpecialRenderedBlock: boolean,
  specialBlockKind: MarkdownSpecialBlockKind | null,
  fallbackReason: MarkdownFallbackReason | null
): MarkdownSourceAnchorProjection {
  return {
    mdBlockStartLine: intersecting[0].startLine,
    mdBlockEndLine: intersecting.at(-1)!.endLine,
    blockIndices: intersecting.map((block) => block.index),
    selectedVisibleText: null,
    visibleTextOccurrence: null,
    isSpecialRenderedBlock,
    specialBlockKind,
    requiresBlockBorderFallback: true,
    fallbackReason,
    normalizedSourceRange: normalizedRange
  }
}

export function projectSourceRangeToMarkdownAnchor(
  source: MarkdownSourceInput,
  range: InlineChatLineRange
): MarkdownSourceAnchorProjection | null {
  const doc = parseMarkdownSourceDocument(source)
  const normalizedRange = normalizeInlineChatLineRange(doc.lineIndex, range)
  if (!normalizedRange) {
    return null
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
  if (selEndOffset <= selStartOffset) {
    return null
  }
  // Use strict character-offset overlap so selections starting at the previous block's EOL do not pull it in.
  const intersecting = doc.blocks.filter(
    (block) => block.sourceEndOffset > selStartOffset && block.sourceStartOffset < selEndOffset
  )
  if (intersecting.length === 0) {
    return null
  }

  const specialBlock = intersecting.find((block) => block.isSpecialRenderedBlock)
  if (specialBlock) {
    return buildBlockFallbackProjection(
      intersecting,
      normalizedRange,
      true,
      specialBlock.specialBlockKind,
      specialBlock.specialBlockKind
    )
  }

  const stream = combineBlockStreams(intersecting)
  const {
    rawVisibleText,
    firstContentSourceStart,
    lastContentSourceEnd,
    overlappingSpecialInline
  } = sliceStreamToSourceOffsets(stream, selStartOffset, selEndOffset)

  if (overlappingSpecialInline) {
    return buildBlockFallbackProjection(
      intersecting,
      normalizedRange,
      true,
      overlappingSpecialInline === 'inline-math' ? 'math' : 'footnote',
      overlappingSpecialInline
    )
  }

  const normalizedSelected = normalizeMarkdownVisibleText(rawVisibleText)
  if (
    normalizedSelected.length === 0 ||
    firstContentSourceStart === null ||
    lastContentSourceEnd === null
  ) {
    const isCalloutHeader = intersecting.some((block) => {
      if (block.calloutKind === undefined) {
        return false
      }
      const headerLine = findCalloutHeaderLine(doc.lineIndex, block.startLine, block.endLine)
      return normalizedRange.startLine <= headerLine && normalizedRange.endLine >= headerLine
    })
    return buildBlockFallbackProjection(
      intersecting,
      normalizedRange,
      false,
      null,
      isCalloutHeader ? 'callout-header' : 'syntax-only'
    )
  }

  // Scope block metadata and occurrence to blocks actually overlapped by visible content (fixpoint invariant).
  const contentBlocks = intersecting.filter(
    (block) =>
      block.sourceEndOffset > firstContentSourceStart &&
      block.sourceStartOffset < lastContentSourceEnd
  )
  const scopedBlocks = contentBlocks.length > 0 ? contentBlocks : intersecting
  const scopedStream =
    scopedBlocks.length === intersecting.length ? stream : combineBlockStreams(scopedBlocks)
  const normalizedBlockMap = buildNormalizedVisibleTextMap(
    scopedStream.visibleText,
    scopedStream.segments
  )
  const visibleTextOccurrence = findNormalizedOccurrenceIndex(
    normalizedBlockMap.text,
    normalizedSelected,
    firstContentSourceStart,
    lastContentSourceEnd,
    normalizedBlockMap.chars
  )

  return {
    mdBlockStartLine: scopedBlocks[0].startLine,
    mdBlockEndLine: scopedBlocks.at(-1)!.endLine,
    blockIndices: scopedBlocks.map((block) => block.index),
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

  const tryResolve = (
    blocks: readonly MarkdownSourceBlock[],
    stream: ReturnType<typeof combineBlockStreams>,
    matchedExactScope: boolean,
    streamIsNarrowed = false
  ): ResolvedMarkdownSourceRange | null =>
    resolveNeedleInBlockStream(
      doc,
      blocks,
      stream,
      normalizedNeedle,
      targetOccurrence,
      matchedExactScope,
      streamIsNarrowed
    )

  if (typeof input.blockIndex === 'number') {
    const targetBlock = doc.blocks[input.blockIndex]
    if (!targetBlock) {
      if (!input.allowDocumentFallback) {
        return null
      }
    } else {
      const scoped = tryResolve([targetBlock], combineBlockStreams([targetBlock]), true)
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
        const subMatch = tryResolve(overlapping, subStream, true, true)
        if (subMatch || !input.allowDocumentFallback) {
          return subMatch
        }
        const enclosingFallback = tryResolve(overlapping, fullStream, false)
        if (enclosingFallback) {
          return enclosingFallback
        }
      } else {
        const blockMatch = tryResolve(overlapping, fullStream, true)
        if (blockMatch || !input.allowDocumentFallback) {
          return blockMatch
        }
      }
    } else if (!input.allowDocumentFallback) {
      return null
    }
  }

  return tryResolve(
    doc.blocks,
    combineBlockStreams(doc.blocks),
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
