import type { InlineChatLineRange } from '../../../../../shared/inline-chat/inline-chat-types'
import { MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES } from '../../../../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import { isUtf8ByteLengthWithinLimit } from '../../../../../shared/text/utf8-byte-limits'
import {
  parseMarkdownSourceDocument,
  resolveMarkdownVisibleSelectionToSourceRange,
  type ParsedMarkdownSourceDocument
} from '@/components/inline-chat/markdown/markdown-inline-anchor-mapper'
import {
  buildNormalizedVisibleTextMap,
  lineColToOffset
} from '@/components/inline-chat/markdown/markdown-source-coordinates'
import {
  combineBlockStreams,
  filterSegmentsToLineRange,
  type ResolvedStreamRange
} from '@/components/inline-chat/markdown/markdown-visible-stream-matching'
import {
  resolveVerifiedSpecialMarkdownBlockFallback,
  shiftInlineChatLineRange,
  sliceMarkdownSourceRange
} from './inline-chat-markdown-occurrence'

// Non-virtualized small docs parse whole source (keeps external reference definitions); larger/virtualized stay bounded.
const MAX_WHOLE_DOC_PARSE_CHARS = 65_536
const MAX_BOUNDED_SLICE_CHARS = 256_000
const MAX_MULTI_BLOCK_SLICE_LINES = 400
const INDENTED_CODE_PREFIX_RE = /^(?: {4}|\t)/

export type PreviewLineBounds = {
  readonly startLine: number
  readonly endLine: number
}

export type ResolvePreviewSourceCoordinatesInput = {
  readonly content: string
  readonly isVirtualizedPreview: boolean
  readonly isDisplayMathSelection?: boolean
  readonly selectedVisibleText: string
  readonly normalizedNeedle: string
  readonly occurrence: number
  readonly firstBlockLines: PreviewLineBounds | null
  readonly lastBlockLines: PreviewLineBounds | null
  readonly isSingleBlock: boolean
  readonly outerFirstLines: PreviewLineBounds | null
  readonly outerLastLines: PreviewLineBounds | null
  readonly virtualFirstLines: PreviewLineBounds | null
  readonly virtualLastLines: PreviewLineBounds | null
  readonly isCodeBlock: boolean
  readonly mdBlockStartLine: number | null
  readonly mdBlockEndLine: number | null
  readonly domBeforeNormalized: string
  readonly domFirstBlockNormalized: string | null
  readonly domLastBlockNormalized: string | null
}

export type ResolvedPreviewSourceCoordinates = {
  readonly range: InlineChatLineRange
  readonly selectedRawText: string
  readonly selectedVisibleText: string | null
  readonly visibleTextOccurrence: number | null
  readonly mdBlockStartLine: number
  readonly mdBlockEndLine: number
}

function sliceContentLines(
  content: string,
  startLine: number,
  endLine: number,
  maxChars: number
): string | null {
  if (startLine < 1 || endLine < startLine || content.length === 0) {
    return null
  }
  let currentLine = 1
  let pos = 0
  while (currentLine < startLine) {
    const nl = content.indexOf('\n', pos)
    if (nl === -1) {
      return null
    }
    pos = nl + 1
    currentLine += 1
  }
  const sliceStart = pos
  while (currentLine < endLine) {
    const nl = content.indexOf('\n', pos)
    if (nl === -1) {
      break
    }
    if (nl - sliceStart > maxChars) {
      return null
    }
    pos = nl + 1
    currentLine += 1
  }
  const endNl = content.indexOf('\n', pos)
  const sliceEnd = endNl === -1 ? content.length : endNl
  if (sliceEnd - sliceStart > maxChars) {
    return null
  }
  return content.slice(sliceStart, sliceEnd)
}

function buildNormalizedAstMapForLines(
  doc: ParsedMarkdownSourceDocument,
  bounds: PreviewLineBounds,
  lineOffset: number
): ReturnType<typeof buildNormalizedVisibleTextMap> | null {
  const localStart = bounds.startLine - lineOffset
  const localEnd = bounds.endLine - lineOffset
  if (localStart < 1 || localEnd < localStart) {
    return null
  }
  const overlapping = doc.blocks.filter(
    (candidate) => candidate.startLine <= localEnd && candidate.endLine >= localStart
  )
  if (overlapping.length === 0) {
    return null
  }
  const narrowed = filterSegmentsToLineRange(
    doc.lineIndex,
    combineBlockStreams(overlapping),
    localStart,
    localEnd
  )
  return buildNormalizedVisibleTextMap(narrowed.visibleText, narrowed.segments)
}

/**
 * Verify that the resolved AST match aligns with rendered DOM block text and prefix boundaries
 * (rejecting context-dependent slices missing external reference definitions).
 */
function verifyResolvedDomAlignment(args: {
  readonly doc: ParsedMarkdownSourceDocument
  readonly resolved: ResolvedStreamRange
  readonly lineOffset: number
  readonly firstBlockLines: PreviewLineBounds | null
  readonly lastBlockLines: PreviewLineBounds | null
  readonly isSingleBlock: boolean
  readonly normalizedNeedle: string
  readonly domBeforeNormalized: string
  readonly domFirstBlockNormalized: string | null
  readonly domLastBlockNormalized: string | null
}): boolean {
  const { firstBlockLines, lastBlockLines, doc, resolved, lineOffset } = args
  if (!firstBlockLines || !lastBlockLines) {
    return false
  }
  const firstMap = buildNormalizedAstMapForLines(doc, firstBlockLines, lineOffset)
  if (!firstMap) {
    return false
  }
  if (args.domFirstBlockNormalized !== null && firstMap.text !== args.domFirstBlockNormalized) {
    return false
  }
  const selStartOffset = lineColToOffset(
    doc.lineIndex,
    resolved.range.startLine,
    resolved.range.startCol
  )
  const matchIdx = firstMap.chars.findIndex((char) => char.sourceEnd > selStartOffset)
  if (matchIdx === -1) {
    return false
  }
  if (firstMap.text.slice(0, matchIdx).trimEnd() !== args.domBeforeNormalized) {
    return false
  }
  if (args.isSingleBlock || !lastBlockLines) {
    return (
      firstMap.text.slice(matchIdx, matchIdx + args.normalizedNeedle.length) ===
      args.normalizedNeedle
    )
  }
  const lastMap = buildNormalizedAstMapForLines(doc, lastBlockLines, lineOffset)
  if (!lastMap) {
    return false
  }
  return args.domLastBlockNormalized === null || lastMap.text === args.domLastBlockNormalized
}

function resolveAgainstParsedSource(
  input: ResolvePreviewSourceCoordinatesInput,
  source: string,
  lineOffset: number
): ResolvedPreviewSourceCoordinates | null {
  if (input.mdBlockStartLine === null || input.mdBlockEndLine === null) {
    return null
  }
  const doc = parseMarkdownSourceDocument(source)
  const localBlockStart = Math.max(1, input.mdBlockStartLine - lineOffset)
  const localBlockEnd = Math.max(localBlockStart, input.mdBlockEndLine - lineOffset)

  if (input.isDisplayMathSelection) {
    return input.isSingleBlock
      ? resolveVerifiedSpecialMarkdownBlockFallback(
          doc,
          localBlockStart,
          localBlockEnd,
          lineOffset,
          true
        )
      : null
  }

  const resolved = resolveMarkdownVisibleSelectionToSourceRange(doc, {
    selectedVisibleText: input.selectedVisibleText,
    visibleTextOccurrence: input.occurrence,
    mdBlockStartLine: localBlockStart,
    mdBlockEndLine: localBlockEnd,
    allowDocumentFallback: false
  })

  if (resolved) {
    if (
      !verifyResolvedDomAlignment({
        doc,
        resolved,
        lineOffset,
        firstBlockLines: input.firstBlockLines,
        lastBlockLines: input.lastBlockLines,
        isSingleBlock: input.isSingleBlock,
        normalizedNeedle: input.normalizedNeedle,
        domBeforeNormalized: input.domBeforeNormalized,
        domFirstBlockNormalized: input.domFirstBlockNormalized,
        domLastBlockNormalized: input.domLastBlockNormalized
      })
    ) {
      return null
    }
    const selectedRawText = sliceMarkdownSourceRange(doc, resolved.range)
    if (
      selectedRawText.trim().length === 0 ||
      !isUtf8ByteLengthWithinLimit(selectedRawText, MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES)
    ) {
      return null
    }
    const visible =
      input.selectedVisibleText.length > 0 &&
      isUtf8ByteLengthWithinLimit(input.selectedVisibleText, MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES)
        ? input.selectedVisibleText
        : null
    return {
      range: shiftInlineChatLineRange(resolved.range, lineOffset),
      selectedRawText,
      selectedVisibleText: visible,
      visibleTextOccurrence: visible !== null ? resolved.visibleTextOccurrence : null,
      mdBlockStartLine: resolved.mdBlockStartLine + lineOffset,
      mdBlockEndLine: resolved.mdBlockEndLine + lineOffset
    }
  }

  return input.isSingleBlock
    ? resolveVerifiedSpecialMarkdownBlockFallback(
        doc,
        localBlockStart,
        localBlockEnd,
        lineOffset,
        false
      )
    : null
}

/**
 * Resolve Preview DOM text & line metadata to exact 1-based source coordinates.
 * Every lookup stays strictly scoped to verified block bounds (never whole-doc fallback).
 */
export function resolveMarkdownPreviewSourceCoordinates(
  input: ResolvePreviewSourceCoordinatesInput
): ResolvedPreviewSourceCoordinates | null {
  if (
    !input.firstBlockLines ||
    !input.lastBlockLines ||
    input.mdBlockStartLine === null ||
    input.mdBlockEndLine === null
  ) {
    return null
  }
  if (input.isVirtualizedPreview || input.content.length > MAX_WHOLE_DOC_PARSE_CHARS) {
    if (!input.outerFirstLines || !input.outerLastLines) {
      return null
    }
    let sliceStartLine = Math.min(input.outerFirstLines.startLine, input.outerLastLines.startLine)
    let sliceEndLine = Math.max(input.outerFirstLines.endLine, input.outerLastLines.endLine)
    if (input.virtualFirstLines && input.virtualLastLines) {
      const virtualStart = Math.min(
        input.virtualFirstLines.startLine,
        input.virtualLastLines.startLine
      )
      const virtualEnd = Math.max(input.virtualFirstLines.endLine, input.virtualLastLines.endLine)
      if (
        virtualStart <= sliceStartLine &&
        virtualEnd >= sliceEndLine &&
        virtualEnd - virtualStart + 1 <= MAX_MULTI_BLOCK_SLICE_LINES
      ) {
        sliceStartLine = virtualStart
        sliceEndLine = virtualEnd
      }
    }
    if (!input.isSingleBlock && sliceEndLine - sliceStartLine + 1 > MAX_MULTI_BLOCK_SLICE_LINES) {
      return null
    }
    const blockSlice = sliceContentLines(
      input.content,
      sliceStartLine,
      sliceEndLine,
      MAX_BOUNDED_SLICE_CHARS
    )
    if (
      !blockSlice ||
      (sliceStartLine > 1 && (blockSlice.startsWith('---') || blockSlice.startsWith('+++'))) ||
      (INDENTED_CODE_PREFIX_RE.test(blockSlice) && !input.isCodeBlock)
    ) {
      return null
    }
    return resolveAgainstParsedSource(input, blockSlice, sliceStartLine - 1)
  }

  return resolveAgainstParsedSource(input, input.content, 0)
}
