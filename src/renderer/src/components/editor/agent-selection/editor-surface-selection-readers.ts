import type { editor as monacoEditor } from 'monaco-editor'
import type { Editor as TipTapEditor } from '@tiptap/react'
import { getRelativePathInsideRoot } from '@/lib/path'
import { normalizeRelativePath } from '../../../../../shared/file-access/cross-platform-path'
import type {
  CrossWindowSelectionDeliveryMode,
  FormattedEditorSelectionPayload
} from '../../../../../shared/multi-window/global-agent-directory-types'
import { selectedTextEdges } from '../../../../../shared/native-chat/input/quotes/native-chat-quote-selection'
import { editorShortcutMatches } from '../commands/editor-shortcuts'
import { getContextualCopyLineRange } from '../contextual-copy/selection-copy'
import { getRichMarkdownCommentBlocks } from '../rich-markdown/review/rich-markdown-comment-blocks'
import { getRichMarkdownLineRangeFromBlocks } from '../rich-markdown/review/rich-markdown-range-bounds'
import { getRichMarkdownSelectionVisibleText } from '../rich-markdown/review/rich-markdown-visible-text-map'
import { resolveSourceExecutionHostId } from './editor-selection-agent-delivery'
import {
  openEditorSelectionAgentMenu,
  type SelectionAnchorRect
} from './editor-selection-agent-menu-state'
import { formatCrossWindowEditorSelection } from './format-cross-window-editor-selection'

// Prevent a floating bar from intercepting the third click of a triple-click selection.
export const DOUBLE_CLICK_SETTLE_MS = 500

export type CapturedEditorSelection = {
  readonly payload: FormattedEditorSelectionPayload
  readonly rect: SelectionAnchorRect
  readonly preferredSide: 'top' | 'bottom'
  readonly point: { readonly x: number; readonly y: number }
}

export type MonacoSelectionMeta = {
  readonly relativePath: string
  readonly languageId?: string | null
  readonly side?: 'original' | 'modified'
  readonly worktreeId?: string | null
}

export function resolveEnclosingDialogContainer(element: Element | null): HTMLElement | null {
  return element?.closest<HTMLElement>('[role="dialog"]') ?? null
}

/** Dismiss a floating offer when any ancestor scroller (e.g. CombinedDiffViewer) scrolls, ignoring sibling/popover scrolls. */
export function installAncestorScrollDismissListener(
  node: Node,
  onDismiss: () => void
): () => void {
  const onScroll = (event: Event): void => {
    const target = event.target
    if (target instanceof Node && (target === document || target.contains(node))) {
      onDismiss()
    }
  }
  window.addEventListener('scroll', onScroll, true)
  return () => window.removeEventListener('scroll', onScroll, true)
}

export function matchSelectionAgentShortcut(
  event: KeyboardEvent
): CrossWindowSelectionDeliveryMode | null {
  if (editorShortcutMatches('editor.addSelectionToAgent', event)) {
    return 'add-to-chat'
  }
  if (editorShortcutMatches('editor.sendSelectionToAgent', event)) {
    return 'send'
  }
  return null
}

export function openMenuForCapturedSelection(
  captured: CapturedEditorSelection,
  mode: CrossWindowSelectionDeliveryMode,
  sourceWorktreeId: string | null,
  portalContainer: HTMLElement | null
): void {
  openEditorSelectionAgentMenu({
    x: captured.point.x,
    y: captured.point.y,
    deliveryMode: mode,
    portalContainer,
    selection: captured.payload,
    sourceWorktreeId
  })
}

function normalizeDisplayPath(rawPath: string): string {
  const normalized = normalizeRelativePath(rawPath)
  return normalized.length > 0 ? normalized : rawPath
}

function mapCodeFenceLanguage(languageId: string | null | undefined): string | null {
  if (!languageId) {
    return null
  }
  switch (languageId) {
    case 'plaintext':
      return null
    case 'typescript':
      return 'ts'
    case 'javascript':
      return 'js'
    default:
      return languageId
  }
}

export function readMonacoEditorSelection(
  editorInstance: monacoEditor.ICodeEditor,
  meta: MonacoSelectionMeta
): CapturedEditorSelection | null {
  const model = editorInstance.getModel()
  if (!model) {
    return null
  }
  const selections = (editorInstance.getSelections() ?? [])
    .filter((selection) => !selection.isEmpty())
    .sort((a, b) => a.startLineNumber - b.startLineNumber || a.startColumn - b.startColumn)
  const first = selections[0]
  const last = selections.at(-1)
  if (!first || !last) {
    return null
  }
  const selectedText = selections.map((selection) => model.getValueInRange(selection)).join('\n\n')
  if (selectedText.trim().length === 0) {
    return null
  }

  const startRange = getContextualCopyLineRange(first)
  const endRange = getContextualCopyLineRange(last)
  const startLine = startRange.startLine
  const endLine = Math.max(startLine, endRange.endLine)
  const payload = formatCrossWindowEditorSelection({
    selectedText,
    relativeFilePath: normalizeDisplayPath(meta.relativePath),
    startLine,
    endLine,
    languageId: mapCodeFenceLanguage(meta.languageId),
    ...(meta.side !== undefined ? { side: meta.side } : {}),
    sourceWorktreeId: meta.worktreeId ?? null,
    executionHostId: resolveSourceExecutionHostId(meta.worktreeId)
  })

  const box = editorInstance.getContainerDomNode().getBoundingClientRect()
  const startVisible = editorInstance.getScrolledVisiblePosition(first.getStartPosition())
  const endVisible = editorInstance.getScrolledVisiblePosition(last.getEndPosition())
  const anchorLeft = box.left + (startVisible?.left ?? endVisible?.left ?? 24)
  const anchorTop = box.top + (startVisible?.top ?? endVisible?.top ?? 16)
  const anchorBottom =
    box.top + (endVisible ? endVisible.top + endVisible.height : (startVisible?.top ?? 16) + 20)
  const pointLeft = box.left + (endVisible?.left ?? startVisible?.left ?? 24)

  return {
    payload,
    preferredSide: 'bottom',
    rect: {
      left: anchorLeft,
      top: anchorTop,
      right: Math.max(anchorLeft + 1, pointLeft),
      bottom: anchorBottom
    },
    point: {
      x: pointLeft,
      y: anchorBottom
    }
  }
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
}): CapturedEditorSelection | null {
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
}): CapturedEditorSelection | null {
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
