import type { InlineChatLineRange } from '../../../../../shared/inline-chat/inline-chat-types'
import { MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES } from '../../../../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import { isUtf8ByteLengthWithinLimit } from '../../../../../shared/text/utf8-byte-limits'
import type { InlineChatAnchorRect } from '@/store/slices/inline-chat/inline-chat-store-types'
import { projectSourceRangeToMarkdownAnchor } from '@/components/inline-chat/markdown/markdown-inline-anchor-mapper'
import {
  hasFastMonacoPrimaryInlineChatSelection,
  hasValidMonacoPrimaryInlineChatSelection,
  normalizeMonacoPrimarySelectionRange,
  resolvePrimaryRangeWithPreflight,
  type MonacoPrimarySelectionEditorLike,
  type MonacoPrimarySelectionLike,
  type MonacoPrimarySelectionModelLike
} from './inline-chat-monaco-range-preflight'

export {
  hasFastMonacoPrimaryInlineChatSelection,
  hasValidMonacoPrimaryInlineChatSelection,
  normalizeMonacoPrimarySelectionRange,
  type MonacoPrimarySelectionEditorLike,
  type MonacoPrimarySelectionLike,
  type MonacoPrimarySelectionModelLike
}

const MARKDOWN_EXTENSION_RE = /\.(?:md|mdx|markdown)$/i
const MAX_MARKDOWN_PROJECTION_CHARS = 1_000_000

export type MonacoInlineChatSelectionMeta = {
  readonly relativePath: string
  readonly languageId?: string | null
  readonly side?: 'original' | 'modified'
  readonly worktreeId?: string | null
}

export type CapturedInlineChatSelection = {
  readonly range: InlineChatLineRange
  readonly selectedRawText: string
  readonly selectedVisibleText: string | null
  readonly visibleTextOccurrence: number | null
  readonly mdBlockStartLine: number | null
  readonly mdBlockEndLine: number | null
  readonly anchorRect: InlineChatAnchorRect
  readonly languageId: string | null
  readonly relativePath: string
  readonly side?: 'original' | 'modified'
  readonly worktreeId: string | null
}

function readNormalizedPrimarySelection(editorInstance: MonacoPrimarySelectionEditorLike): {
  readonly model: MonacoPrimarySelectionModelLike
  readonly range: InlineChatLineRange
  readonly selectedRawText: string
} | null {
  const preflight = resolvePrimaryRangeWithPreflight(editorInstance)
  if (!preflight) {
    return null
  }
  const selectedRawText = preflight.model.getValueInRange(preflight.monacoRange)
  if (
    selectedRawText.trim().length === 0 ||
    !isUtf8ByteLengthWithinLimit(selectedRawText, MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES)
  ) {
    return null
  }
  return { model: preflight.model, range: preflight.range, selectedRawText }
}

function isMarkdownLanguageOrPath(
  languageId: string | null | undefined,
  relativePath: string
): boolean {
  const normalizedLanguage = languageId?.trim().toLowerCase()
  if (normalizedLanguage === 'markdown' || normalizedLanguage === 'md') {
    return true
  }
  return MARKDOWN_EXTENSION_RE.test(relativePath)
}

function resolveMonacoMarkdownProjection(
  model: MonacoPrimarySelectionModelLike,
  range: InlineChatLineRange,
  languageId: string | null | undefined,
  relativePath: string
): Pick<
  CapturedInlineChatSelection,
  'selectedVisibleText' | 'visibleTextOccurrence' | 'mdBlockStartLine' | 'mdBlockEndLine'
> {
  if (
    !isMarkdownLanguageOrPath(languageId, relativePath) ||
    model.getValueLength() > MAX_MARKDOWN_PROJECTION_CHARS
  ) {
    return {
      selectedVisibleText: null,
      visibleTextOccurrence: null,
      mdBlockStartLine: null,
      mdBlockEndLine: null
    }
  }
  try {
    const projection = projectSourceRangeToMarkdownAnchor(model.getValue(), range)
    if (!projection) {
      return {
        selectedVisibleText: null,
        visibleTextOccurrence: null,
        mdBlockStartLine: null,
        mdBlockEndLine: null
      }
    }
    const visibleText =
      projection.selectedVisibleText &&
      projection.selectedVisibleText.length > 0 &&
      isUtf8ByteLengthWithinLimit(
        projection.selectedVisibleText,
        MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES
      )
        ? projection.selectedVisibleText
        : null
    return {
      selectedVisibleText: visibleText,
      visibleTextOccurrence: visibleText !== null ? projection.visibleTextOccurrence : null,
      mdBlockStartLine: projection.mdBlockStartLine,
      mdBlockEndLine: projection.mdBlockEndLine
    }
  } catch {
    return {
      selectedVisibleText: null,
      visibleTextOccurrence: null,
      mdBlockStartLine: null,
      mdBlockEndLine: null
    }
  }
}

function buildMonacoAnchorRect(
  editorInstance: MonacoPrimarySelectionEditorLike,
  range: InlineChatLineRange
): InlineChatAnchorRect {
  const box = editorInstance.getContainerDomNode().getBoundingClientRect()
  const startVisible = editorInstance.getScrolledVisiblePosition({
    lineNumber: range.startLine,
    column: range.startCol
  })
  const endVisible = editorInstance.getScrolledVisiblePosition({
    lineNumber: range.endLine,
    column: range.endCol
  })
  const left = box.left + (startVisible?.left ?? endVisible?.left ?? 24)
  const top = box.top + (startVisible?.top ?? endVisible?.top ?? 16)
  const right = box.left + (endVisible?.left ?? startVisible?.left ?? 24)
  const bottom =
    box.top +
    (endVisible
      ? endVisible.top + endVisible.height
      : startVisible
        ? startVisible.top + startVisible.height
        : 36)
  return {
    top,
    left,
    width: Math.max(1, right - left),
    height: Math.max(1, bottom - top)
  }
}

/**
 * Independent Spec §7.1 primary-only Monaco selection reader for Inline Chat.
 * Never calls `getSelections()` or concatenates secondary cursors.
 */
export function readMonacoPrimaryInlineChatSelection(
  editorInstance: MonacoPrimarySelectionEditorLike,
  meta: MonacoInlineChatSelectionMeta
): CapturedInlineChatSelection | null {
  const normalized = readNormalizedPrimarySelection(editorInstance)
  if (!normalized) {
    return null
  }
  const { model, range, selectedRawText } = normalized
  const languageId = meta.languageId ?? model.getLanguageId() ?? null
  const markdownMeta = resolveMonacoMarkdownProjection(model, range, languageId, meta.relativePath)

  return {
    range,
    selectedRawText,
    ...markdownMeta,
    anchorRect: buildMonacoAnchorRect(editorInstance, range),
    languageId,
    relativePath: meta.relativePath,
    ...(meta.side !== undefined ? { side: meta.side } : {}),
    worktreeId: meta.worktreeId ?? null
  }
}
