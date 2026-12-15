import type { Editor as TipTapEditor } from '@tiptap/react'
import { getRelativePathInsideRoot } from '@/lib/path'
import { normalizeMarkdownVisibleText } from '@/components/inline-chat/markdown/markdown-inline-anchor-mapper'
import { normalizeRelativePath } from '../../../../../shared/file-access/cross-platform-path'
import type { FormattedEditorSelectionPayload } from '../../../../../shared/multi-window/global-agent-directory-types'
import { selectedTextEdges } from '../../../../../shared/native-chat/input/quotes/native-chat-quote-selection'
import { getRichMarkdownCommentBlocks } from '../rich-markdown/review/rich-markdown-comment-blocks'
import { getRichMarkdownLineRangeFromBlocks } from '../rich-markdown/review/rich-markdown-range-bounds'
import { getRichMarkdownSelectionVisibleText } from '../rich-markdown/review/rich-markdown-visible-text-map'
import { resolveSourceExecutionHostId } from './editor-selection-agent-delivery'
import type { SelectionAnchorRect } from './editor-selection-agent-menu-state'
import { formatCrossWindowEditorSelection } from './format-cross-window-editor-selection'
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

export type CapturedMarkdownSurfaceSelection = {
  readonly payload: FormattedEditorSelectionPayload
  readonly rect: SelectionAnchorRect
  readonly preferredSide: 'top' | 'bottom'
  readonly point: { readonly x: number; readonly y: number }
}

function normalizeDisplayPath(rawPath: string): string {
  const normalized = normalizeRelativePath(rawPath)
  return normalized.length > 0 ? normalized : rawPath
}

function readDomBlockSourceLines(node: Node, root: HTMLElement): [number, number] | null {
  const block = node.parentElement?.closest<HTMLElement>('[data-source-line][data-source-end-line]')
  const start = Number(block?.dataset.sourceLine)
  const end = Number(block?.dataset.sourceEndLine)
  return block && root.contains(block) && Number.isInteger(start) && start > 0 && end >= start
    ? [start, end]
    : null
}

function rectFromDomRange(
  range: Range,
  point?: { readonly x: number; readonly y: number } | null
): { rect: SelectionAnchorRect; point: { x: number; y: number } } {
  const bounds = range.getBoundingClientRect()
  const rects = [...range.getClientRects()].filter((item) => item.width > 0 || item.height > 0)
  const endRect = rects.at(-1) ?? bounds
  const x = point?.x ?? endRect.right
  const y = point?.y ?? endRect.bottom
  return {
    rect: {
      left: point?.x ?? bounds.left,
      top: point?.y ?? bounds.top,
      right: point?.x ?? endRect.right,
      bottom: endRect.bottom
    },
    point: { x, y }
  }
}

export function readDomMarkdownPreviewSelection(args: {
  root: HTMLElement
  content: string
  relativePath: string
  worktreeId: string | null
  pointerPoint?: { readonly x: number; readonly y: number } | null
}): CapturedMarkdownSurfaceSelection | null {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) {
    return null
  }
  const range = selection.getRangeAt(0)
  if (!args.root.contains(range.commonAncestorContainer)) {
    return null
  }
  const edges = selectedTextEdges(range)
  const selected = selection.toString().trim()
  if (!edges || selected.length === 0) {
    return null
  }

  const first = readDomBlockSourceLines(edges.first, args.root)
  const last = readDomBlockSourceLines(edges.last, args.root)
  let startLine = 1
  let endLine = Math.max(1, selected.split(/\r?\n/).length)
  let selectedText = selected
  if (first && last) {
    startLine = Math.min(first[0], last[0])
    endLine = Math.max(first[1], last[1])
    selectedText = args.content
      .split(/\r?\n/)
      .slice(startLine - 1, endLine)
      .join('\n')
  }

  const payload = formatCrossWindowEditorSelection({
    selectedText,
    relativeFilePath: normalizeDisplayPath(args.relativePath),
    startLine,
    endLine,
    languageId: 'md',
    sourceWorktreeId: args.worktreeId,
    executionHostId: resolveSourceExecutionHostId(args.worktreeId)
  })
  const geometry = rectFromDomRange(range, args.pointerPoint)
  return { payload, preferredSide: 'top', ...geometry }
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

export function readRichMarkdownEditorSelection(args: {
  editor: TipTapEditor
  root: HTMLElement
  relativePath: string
  sourceLineOffset: number
  worktreeId: string
  pointerPoint?: { readonly x: number; readonly y: number } | null
}): CapturedMarkdownSurfaceSelection | null {
  const { from, to, empty } = args.editor.state.selection
  if (empty) {
    return null
  }
  const selectedText = getRichMarkdownSelectionVisibleText(args.editor.state)
  if (selectedText.length === 0) {
    return null
  }

  const blocks = getRichMarkdownCommentBlocks(args.editor)
  const overlapping = blocks.filter((block) => from <= block.to && to >= block.from)
  const targetBlocks = overlapping.length > 0 ? overlapping : blocks.slice(0, 1)
  const range = getRichMarkdownLineRangeFromBlocks(targetBlocks) ?? { lineNumber: 1 }
  const startLine = Math.max(1, (range.startLine ?? range.lineNumber) + args.sourceLineOffset)
  const endLine = Math.max(startLine, range.lineNumber + args.sourceLineOffset)

  const payload = formatCrossWindowEditorSelection({
    selectedText,
    relativeFilePath: normalizeDisplayPath(args.relativePath),
    startLine,
    endLine,
    languageId: 'md',
    sourceWorktreeId: args.worktreeId,
    executionHostId: resolveSourceExecutionHostId(args.worktreeId)
  })

  try {
    const startCoords = args.editor.view.coordsAtPos(from)
    const endCoords = args.editor.view.coordsAtPos(to)
    const x = args.pointerPoint?.x ?? endCoords.right
    const y = args.pointerPoint?.y ?? endCoords.bottom
    return {
      payload,
      preferredSide: 'top',
      rect: {
        left: args.pointerPoint?.x ?? startCoords.left,
        top: args.pointerPoint?.y ?? startCoords.top,
        right: args.pointerPoint?.x ?? endCoords.right,
        bottom: endCoords.bottom
      },
      point: { x, y }
    }
  } catch {
    const rootRect = args.root.getBoundingClientRect()
    return {
      payload,
      preferredSide: 'top',
      rect: {
        left: rootRect.left + 24,
        top: rootRect.top + 48,
        right: rootRect.left + 25,
        bottom: rootRect.top + 68
      },
      point: { x: rootRect.left + 24, y: rootRect.top + 68 }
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
