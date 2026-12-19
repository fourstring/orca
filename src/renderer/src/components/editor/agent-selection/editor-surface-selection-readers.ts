import type { editor as monacoEditor } from 'monaco-editor'
import { editorShortcutMatches } from '../commands/editor-shortcuts'
import type { SelectionAnchorRect } from './editor-selection-agent-menu-state'
import type { InlineChatDiffLayout } from '@/components/inline-chat/surface-registry'
import type { InlineChatSelectionContext } from './inline-chat-selection-eligibility'

export {
  hasValidMonacoPrimaryInlineChatSelection,
  normalizeMonacoPrimarySelectionRange,
  readMonacoPrimaryInlineChatSelection,
  type CapturedInlineChatSelection,
  type MonacoInlineChatSelectionMeta
} from './inline-chat-monaco-selection-reader'
export {
  canOfferRichMarkdownInlineChatSelection,
  readRichMarkdownInlineChatSelection,
  type ReadRichMarkdownInlineChatSelectionArgs
} from './inline-chat-rich-markdown-selection-reader'
export {
  canOfferDomMarkdownPreviewInlineChatSelection,
  readDomMarkdownPreviewInlineChatSelection,
  readDomMarkdownPreviewSelectionAnchor,
  readRichMarkdownSelectionAnchor,
  resolveRichMarkdownRelativePath,
  type ReadDomMarkdownPreviewInlineChatSelectionArgs
} from './markdown-surface-selection-readers'

// Prevent a floating bar from intercepting the third click of a triple-click selection.
export const DOUBLE_CLICK_SETTLE_MS = 500

export type SelectionAnchorGeometry = {
  readonly rect: SelectionAnchorRect
  readonly preferredSide: 'top' | 'bottom'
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
  readonly readModelFileText?: (model: monacoEditor.ITextModel) => string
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

export function readMonacoSelectionAnchor(
  editorInstance: monacoEditor.ICodeEditor
): SelectionAnchorGeometry | null {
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
  const hasVisibleText = selections.some(
    (selection) => model.getValueInRange(selection).trim().length > 0
  )
  if (!hasVisibleText) {
    return null
  }

  const box = editorInstance.getContainerDomNode().getBoundingClientRect()
  const startVisible = editorInstance.getScrolledVisiblePosition(first.getStartPosition())
  const endVisible = editorInstance.getScrolledVisiblePosition(last.getEndPosition())
  const anchorLeft = box.left + (startVisible?.left ?? endVisible?.left ?? 24)
  const anchorTop = box.top + (startVisible?.top ?? endVisible?.top ?? 16)
  const anchorBottom =
    box.top + (endVisible ? endVisible.top + endVisible.height : (startVisible?.top ?? 16) + 20)
  const pointLeft = box.left + (endVisible?.left ?? startVisible?.left ?? 24)

  return {
    preferredSide: 'bottom',
    rect: {
      left: anchorLeft,
      top: anchorTop,
      right: Math.max(anchorLeft + 1, pointLeft),
      bottom: anchorBottom
    }
  }
}
