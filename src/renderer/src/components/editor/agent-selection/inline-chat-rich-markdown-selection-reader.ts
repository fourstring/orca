import type { Editor as TipTapEditor } from '@tiptap/react'
import { MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES } from '../../../../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import { isUtf8ByteLengthWithinLimit } from '../../../../../shared/text/utf8-byte-limits'
import type { InlineChatAnchorRect } from '@/store/slices/inline-chat/inline-chat-store-types'
import {
  alignMarkdownBlocksWithProseMirror,
  normalizeMarkdownVisibleText,
  parseMarkdownSourceDocument,
  readProseMirrorTopLevelBlockDescriptors,
  resolveMarkdownVisibleSelectionToSourceRange,
  type MarkdownSourceBlock,
  type ResolvedMarkdownSourceRange
} from '@/components/inline-chat/markdown/markdown-inline-anchor-mapper'
import {
  getRichMarkdownSelectionVisibleText,
  getRichMarkdownVisibleText
} from '../rich-markdown/review/rich-markdown-visible-text-map'
import {
  countNormalizedVisibleOccurrencesBefore,
  resolveSpecialMarkdownBlocksFallback,
  sliceMarkdownSourceRange
} from './inline-chat-markdown-occurrence'
import type { CapturedInlineChatSelection } from './inline-chat-monaco-selection-reader'

export type ReadRichMarkdownInlineChatSelectionArgs = {
  readonly editor: TipTapEditor
  readonly root: HTMLElement
  readonly relativePath: string
  readonly worktreeId: string | null
  /** Verified full markdown source (including frontmatter). Lossy editor serialization is never used. */
  readonly markdownSource: string | null | undefined
  readonly pointerPoint?: { readonly x: number; readonly y: number } | null
}

function buildRichMarkdownAnchorRect(
  editor: TipTapEditor,
  root: HTMLElement,
  from: number,
  to: number,
  pointerPoint?: { readonly x: number; readonly y: number } | null
): InlineChatAnchorRect {
  try {
    const startCoords = editor.view.coordsAtPos(from)
    const endCoords = editor.view.coordsAtPos(to)
    const left = Math.min(startCoords.left, endCoords.left)
    const top = Math.min(startCoords.top, endCoords.top)
    const right = Math.max(startCoords.right, endCoords.right)
    const bottom = Math.max(startCoords.bottom, endCoords.bottom)
    return {
      top,
      left,
      width: Math.max(1, right - left),
      height: Math.max(1, bottom - top)
    }
  } catch {
    const rootRect = root.getBoundingClientRect()
    return {
      top: pointerPoint?.y ?? rootRect.top + 48,
      left: pointerPoint?.x ?? rootRect.left + 24,
      width: 1,
      height: 20
    }
  }
}

/** Lightweight hot-path preflight for floating bar offers (no AST parse or serialization). */
export function canOfferRichMarkdownInlineChatSelection(editor: TipTapEditor): boolean {
  if (editor.state.selection.empty) {
    return false
  }
  const selectedVisibleText = getRichMarkdownSelectionVisibleText(editor.state)
  return (
    normalizeMarkdownVisibleText(selectedVisibleText).length > 0 &&
    isUtf8ByteLengthWithinLimit(selectedVisibleText, MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES)
  )
}

/**
 * Read a TipTap Rich Markdown selection and map it to exact 1-based source coordinates using
 * the verified full edit source (with frontmatter). Refuses unverifiable coordinates rather than
 * falling back to lossy canonical serialization.
 */
export function readRichMarkdownInlineChatSelection(
  args: ReadRichMarkdownInlineChatSelectionArgs
): CapturedInlineChatSelection | null {
  const { editor, root, relativePath, worktreeId, pointerPoint } = args
  const { from, to, empty } = editor.state.selection
  if (empty) {
    return null
  }
  const selectedVisibleText = getRichMarkdownSelectionVisibleText(editor.state)
  const normalizedNeedle = normalizeMarkdownVisibleText(selectedVisibleText)
  if (
    normalizedNeedle.length === 0 ||
    !isUtf8ByteLengthWithinLimit(selectedVisibleText, MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES)
  ) {
    return null
  }

  const sourceText =
    typeof args.markdownSource === 'string' && args.markdownSource.trim().length > 0
      ? args.markdownSource
      : null
  if (sourceText === null) {
    return null
  }

  const doc = parseMarkdownSourceDocument(sourceText)
  if (doc.blocks.length === 0) {
    return null
  }

  const pmDescriptors = readProseMirrorTopLevelBlockDescriptors(editor)
  const overlappingPmIndices: number[] = []
  let scopeFrom: number | null = null
  editor.state.doc.forEach((child, offset, index) => {
    const childEnd = offset + child.nodeSize
    if (from < childEnd && to > offset) {
      overlappingPmIndices.push(index)
      scopeFrom = scopeFrom === null ? offset : Math.min(scopeFrom, offset)
    }
  })

  const nonEmptyOverlappingPmIndices = overlappingPmIndices.filter((pmIndex) => {
    const descriptor = pmDescriptors[pmIndex]
    if (!descriptor) {
      return false
    }
    if (descriptor.isSyntheticTrailingParagraph || descriptor.isEmpty === true) {
      return false
    }
    return (
      descriptor.isEmpty === false ||
      descriptor.kind !== 'paragraph' ||
      normalizeMarkdownVisibleText(descriptor.visibleText).length > 0
    )
  })
  if (nonEmptyOverlappingPmIndices.length === 0) {
    return null
  }

  const alignment = alignMarkdownBlocksWithProseMirror(doc.blocks, pmDescriptors)
  const mappedSourceIndices: number[] = []
  for (const pmIndex of nonEmptyOverlappingPmIndices) {
    const sourceIndex = alignment.pmToSource[pmIndex]
    if (sourceIndex === null || sourceIndex === undefined) {
      return null
    }
    mappedSourceIndices.push(sourceIndex)
  }

  const beforeText =
    scopeFrom !== null && from > scopeFrom
      ? getRichMarkdownVisibleText(editor.state.doc, scopeFrom, from)
      : ''
  const rawSelectionText = getRichMarkdownVisibleText(editor.state.doc, from, to)
  const occurrence = countNormalizedVisibleOccurrencesBefore(
    beforeText,
    rawSelectionText,
    normalizedNeedle
  )

  let resolved: ResolvedMarkdownSourceRange | null = null
  let candidateBlocks: MarkdownSourceBlock[] = []
  if (mappedSourceIndices.length === 1) {
    const blockIndex = mappedSourceIndices[0]
    candidateBlocks = doc.blocks[blockIndex] ? [doc.blocks[blockIndex]] : []
    resolved = resolveMarkdownVisibleSelectionToSourceRange(doc, {
      selectedVisibleText,
      visibleTextOccurrence: occurrence,
      blockIndex,
      allowDocumentFallback: false
    })
  } else {
    candidateBlocks = doc.blocks.slice(
      Math.min(...mappedSourceIndices),
      Math.max(...mappedSourceIndices) + 1
    )
    resolved = resolveMarkdownVisibleSelectionToSourceRange(doc, {
      selectedVisibleText,
      visibleTextOccurrence: occurrence,
      mdBlockStartLine: candidateBlocks[0]?.startLine,
      mdBlockEndLine: candidateBlocks.at(-1)?.endLine,
      allowDocumentFallback: false
    })
  }

  const anchorRect = buildRichMarkdownAnchorRect(editor, root, from, to, pointerPoint)
  if (resolved) {
    const selectedRawText = sliceMarkdownSourceRange(doc, resolved.range)
    if (
      selectedRawText.trim().length === 0 ||
      !isUtf8ByteLengthWithinLimit(selectedRawText, MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES)
    ) {
      return null
    }
    return {
      range: resolved.range,
      selectedRawText,
      selectedVisibleText,
      visibleTextOccurrence: resolved.visibleTextOccurrence,
      mdBlockStartLine: resolved.mdBlockStartLine,
      mdBlockEndLine: resolved.mdBlockEndLine,
      anchorRect,
      languageId: 'markdown',
      relativePath,
      worktreeId
    }
  }

  const fallback = resolveSpecialMarkdownBlocksFallback(doc, candidateBlocks)
  if (fallback) {
    return {
      range: fallback.range,
      selectedRawText: fallback.selectedRawText,
      selectedVisibleText: null,
      visibleTextOccurrence: null,
      mdBlockStartLine: fallback.mdBlockStartLine,
      mdBlockEndLine: fallback.mdBlockEndLine,
      anchorRect,
      languageId: 'markdown',
      relativePath,
      worktreeId
    }
  }
  return null
}
