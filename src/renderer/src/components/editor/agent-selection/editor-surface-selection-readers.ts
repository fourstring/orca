import type { editor as monacoEditor } from 'monaco-editor'
import { normalizeRelativePath } from '../../../../../shared/file-access/cross-platform-path'
import type {
  CrossWindowSelectionDeliveryMode,
  FormattedEditorSelectionPayload
} from '../../../../../shared/multi-window/global-agent-directory-types'
import { editorShortcutMatches } from '../commands/editor-shortcuts'
import { getContextualCopyLineRange } from '../contextual-copy/selection-copy'
import { resolveSourceExecutionHostId } from './editor-selection-agent-delivery'
import {
  openEditorSelectionAgentMenu,
  type SelectionAnchorRect
} from './editor-selection-agent-menu-state'
import { formatCrossWindowEditorSelection } from './format-cross-window-editor-selection'
import type { InlineChatDiffLayout } from '@/components/inline-chat/inline-chat-surface-registry'
import type { InlineChatSelectionContext } from './inline-chat-selection-eligibility'

export {
  hasValidMonacoPrimaryInlineChatSelection,
  normalizeMonacoPrimarySelectionRange,
  readMonacoPrimaryInlineChatSelection,
  type CapturedInlineChatSelection,
  type MonacoInlineChatSelectionMeta
} from './inline-chat-monaco-selection-reader'
export {
  canOfferDomMarkdownPreviewInlineChatSelection,
  readDomMarkdownPreviewInlineChatSelection,
  type ReadDomMarkdownPreviewInlineChatSelectionArgs
} from './inline-chat-markdown-preview-selection-reader'
export {
  canOfferRichMarkdownInlineChatSelection,
  readRichMarkdownInlineChatSelection,
  type ReadRichMarkdownInlineChatSelectionArgs
} from './inline-chat-rich-markdown-selection-reader'
export {
  readDomMarkdownPreviewSelection,
  readRichMarkdownEditorSelection,
  resolveRichMarkdownRelativePath
} from './markdown-surface-selection-readers'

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
  readonly viewStateId?: string | null
  readonly sectionKey?: string | null
  readonly effectiveDiffLayout?: InlineChatDiffLayout | null
  readonly requireProvenLiveDraft?: boolean
  readonly inlineChat?: InlineChatSelectionContext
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

export function matchOpenInlineChatShortcut(event: KeyboardEvent): boolean {
  return editorShortcutMatches('editor.openInlineChat', event)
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
