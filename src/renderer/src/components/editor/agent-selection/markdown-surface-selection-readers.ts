import type { Editor as TipTapEditor } from '@tiptap/react'
import { getRelativePathInsideRoot } from '@/lib/path'
import { normalizeMarkdownVisibleText } from '@/components/inline-chat/markdown/markdown-inline-anchor-mapper'
import { normalizeRelativePath } from '../../../../../shared/file-access/cross-platform-path'
import { selectedTextEdges } from '../../../../../shared/native-chat/input/quotes/native-chat-quote-selection'
import { getRichMarkdownSelectionVisibleText } from '../rich-markdown/review/rich-markdown-visible-text-map'
import type { SelectionAnchorRect } from './editor-selection-agent-menu-state'
import { countNormalizedVisibleOccurrencesBefore } from './inline-chat-markdown-occurrence'
import {
  anchorRectFromDomRange,
  canOfferDomMarkdownPreviewInlineChatSelection,
  collectDomTextInScope,
  inspectDomMarkdownPreviewSelection,
  isCodeBlockDomElement
} from './inline-chat-markdown-preview-dom-inspection'
import { resolveMarkdownPreviewSourceCoordinates } from './inline-chat-markdown-preview-source-alignment'
import type { CapturedInlineChatSelection } from './inline-chat-monaco-selection-reader'

export { canOfferDomMarkdownPreviewInlineChatSelection }

type MarkdownSelectionAnchor = {
  readonly rect: SelectionAnchorRect
  readonly preferredSide: 'top' | 'bottom'
}

function normalizeDisplayPath(rawPath: string): string {
  const normalized = normalizeRelativePath(rawPath)
  return normalized.length > 0 ? normalized : rawPath
}

function rectFromDomRange(
  range: Range,
  point?: { readonly x: number; readonly y: number } | null
): SelectionAnchorRect {
  const bounds = range.getBoundingClientRect()
  const rects = [...range.getClientRects()].filter((item) => item.width > 0 || item.height > 0)
  const endRect = rects.at(-1) ?? bounds
  return {
    left: point?.x ?? bounds.left,
    top: point?.y ?? bounds.top,
    right: point?.x ?? endRect.right,
    bottom: endRect.bottom
  }
}

export function readDomMarkdownPreviewSelectionAnchor(args: {
  root: HTMLElement
  pointerPoint?: { readonly x: number; readonly y: number } | null
}): MarkdownSelectionAnchor | null {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) {
    return null
  }
  const range = selection.getRangeAt(0)
  if (!args.root.contains(range.commonAncestorContainer)) {
    return null
  }
  const edges = selectedTextEdges(range)
  if (!edges || selection.toString().trim().length === 0) {
    return null
  }
  // Why bottom: upstream SelectionAddToChatPopover anchors on side="top", so placing Quick chat below avoids overlap.
  return { preferredSide: 'bottom', rect: rectFromDomRange(range, args.pointerPoint) }
}

export function resolveRichMarkdownRelativePath(args: {
  filePath: string
  worktreeRoot: string | null
  markdownAnnotationFilePath?: string
}): string {
  if (args.markdownAnnotationFilePath) {
    return normalizeDisplayPath(args.markdownAnnotationFilePath)
  }
  return (
    getRelativePathInsideRoot(args.filePath, args.worktreeRoot) ??
    normalizeDisplayPath(args.filePath)
  )
}

export function readRichMarkdownSelectionAnchor(args: {
  editor: TipTapEditor
  root: HTMLElement
  pointerPoint?: { readonly x: number; readonly y: number } | null
}): MarkdownSelectionAnchor | null {
  const { from, to, empty } = args.editor.state.selection
  if (empty) {
    return null
  }
  const selectedText = getRichMarkdownSelectionVisibleText(args.editor.state)
  if (selectedText.length === 0) {
    return null
  }

  try {
    const startCoords = args.editor.view.coordsAtPos(from)
    const endCoords = args.editor.view.coordsAtPos(to)
    return {
      preferredSide: 'bottom',
      rect: {
        left: args.pointerPoint?.x ?? startCoords.left,
        top: args.pointerPoint?.y ?? startCoords.top,
        right: args.pointerPoint?.x ?? endCoords.right,
        bottom: endCoords.bottom
      }
    }
  } catch {
    const rootRect = args.root.getBoundingClientRect()
    return {
      preferredSide: 'bottom',
      rect: {
        left: rootRect.left + 24,
        top: rootRect.top + 48,
        right: rootRect.left + 25,
        bottom: rootRect.top + 68
      }
    }
  }
}

export type ReadDomMarkdownPreviewInlineChatSelectionArgs = {
  readonly root: HTMLElement
  readonly content: string
  readonly relativePath: string
  readonly worktreeId: string | null
  readonly pointerPoint?: { readonly x: number; readonly y: number } | null
}

/** Read a Markdown Preview DOM selection and map it to exact 1-based source coordinates. */
export function readDomMarkdownPreviewInlineChatSelection(
  args: ReadDomMarkdownPreviewInlineChatSelectionArgs
): CapturedInlineChatSelection | null {
  const inspected = inspectDomMarkdownPreviewSelection(args.root, args.content)
  if (!inspected) {
    return null
  }
  const {
    domRange,
    bodyRoot,
    hasMarkdownBody,
    isVirtualizedPreview,
    isDisplayMathSelection,
    rawVisible,
    selectedVisibleText,
    normalizedNeedle,
    firstBlock,
    lastBlock,
    outerFirstBlock,
    outerLastBlock,
    virtualFirstBlockLines,
    virtualLastBlockLines,
    mdBlockStartLine,
    mdBlockEndLine
  } = inspected

  const beforeText = collectDomTextInScope(firstBlock.element, bodyRoot, hasMarkdownBody, {
    container: domRange.startContainer,
    offset: domRange.startOffset
  })
  const occurrence = countNormalizedVisibleOccurrencesBefore(
    beforeText,
    rawVisible,
    normalizedNeedle
  )
  const isSingleBlock = firstBlock.element === lastBlock.element
  const resolved = resolveMarkdownPreviewSourceCoordinates({
    content: args.content,
    isVirtualizedPreview,
    isDisplayMathSelection,
    selectedVisibleText,
    normalizedNeedle,
    occurrence,
    firstBlockLines: { startLine: firstBlock.startLine, endLine: firstBlock.endLine },
    lastBlockLines: { startLine: lastBlock.startLine, endLine: lastBlock.endLine },
    isSingleBlock,
    outerFirstLines: outerFirstBlock
      ? { startLine: outerFirstBlock.startLine, endLine: outerFirstBlock.endLine }
      : null,
    outerLastLines: outerLastBlock
      ? { startLine: outerLastBlock.startLine, endLine: outerLastBlock.endLine }
      : null,
    virtualFirstLines: virtualFirstBlockLines,
    virtualLastLines: virtualLastBlockLines,
    isCodeBlock: outerFirstBlock ? isCodeBlockDomElement(outerFirstBlock.element) : false,
    mdBlockStartLine,
    mdBlockEndLine,
    domBeforeNormalized: normalizeMarkdownVisibleText(beforeText),
    domFirstBlockNormalized: normalizeMarkdownVisibleText(
      collectDomTextInScope(firstBlock.element, bodyRoot, hasMarkdownBody)
    ),
    domLastBlockNormalized: !isSingleBlock
      ? normalizeMarkdownVisibleText(
          collectDomTextInScope(lastBlock.element, bodyRoot, hasMarkdownBody)
        )
      : null
  })
  if (!resolved) {
    return null
  }
  return {
    ...resolved,
    anchorRect: anchorRectFromDomRange(domRange, args.pointerPoint),
    languageId: 'markdown',
    relativePath: args.relativePath,
    worktreeId: args.worktreeId
  }
}
