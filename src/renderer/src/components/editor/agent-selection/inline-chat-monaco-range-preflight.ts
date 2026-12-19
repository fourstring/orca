import type { editor as monacoEditor } from 'monaco-editor'
import type { InlineChatLineRange } from '../../../../../shared/inline-chat/inline-chat-types'
import { MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES } from '../../../../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import { isUtf8ByteLengthWithinLimit } from '../../../../../shared/text/utf8-byte-limits'

// Small bounded range slice limit for per-tick cursor availability checks (never reads whole lines).
const CURSOR_TICK_BOUNDED_PROBE_MAX_CHARS = 4_096
// Matches String.prototype.trim() Unicode whitespace semantics (including U+3000) without copying.
const NON_WHITESPACE_RE = /\S/

export type MonacoPrimarySelectionLike = {
  readonly startLineNumber: number
  readonly startColumn: number
  readonly endLineNumber: number
  readonly endColumn: number
  isEmpty: () => boolean
}

export type MonacoPrimarySelectionModelLike = Pick<
  monacoEditor.ITextModel,
  | 'getLineCount'
  | 'getLineMaxColumn'
  | 'getValueInRange'
  | 'getValueLengthInRange'
  | 'getLanguageId'
  | 'getValue'
  | 'getValueLength'
>

export type MonacoPrimarySelectionEditorLike = {
  getModel: () => MonacoPrimarySelectionModelLike | null
  getSelection: () => MonacoPrimarySelectionLike | null
  getContainerDomNode: () => { getBoundingClientRect: () => Pick<DOMRect, 'left' | 'top'> }
  getScrolledVisiblePosition: (position: {
    readonly lineNumber: number
    readonly column: number
  }) => { readonly top: number; readonly left: number; readonly height: number } | null
}

/** Normalize Monaco 1-based selection coordinates to Spec §3.4 half-open `[startCol, endCol)`. */
export function normalizeMonacoPrimarySelectionRange(
  selection: {
    readonly startLineNumber: number
    readonly startColumn: number
    readonly endLineNumber: number
    readonly endColumn: number
  },
  lineCount: number,
  getLineMaxColumn: (lineNumber: number) => number
): InlineChatLineRange | null {
  if (lineCount < 1) {
    return null
  }
  const startLine = Math.max(1, Math.min(selection.startLineNumber, lineCount))
  let endLine = Math.max(startLine, Math.min(selection.endLineNumber, lineCount))
  const startMaxCol = Math.max(1, getLineMaxColumn(startLine))
  const startCol = Math.max(1, Math.min(selection.startColumn, startMaxCol))
  let endCol = Math.max(1, Math.min(selection.endColumn, Math.max(1, getLineMaxColumn(endLine))))

  // Spec §3.4: Monaco whole-line drag ending at (L+1, col 1) normalizes to end of line L.
  if (endLine > startLine && endCol === 1) {
    endLine -= 1
    endCol = Math.max(1, getLineMaxColumn(endLine))
  }
  if (endLine === startLine && endCol <= startCol) {
    return null
  }
  return { startLine, startCol, endLine, endCol }
}

export function toMonacoIRange(range: InlineChatLineRange): {
  readonly startLineNumber: number
  readonly startColumn: number
  readonly endLineNumber: number
  readonly endColumn: number
} {
  return {
    startLineNumber: range.startLine,
    startColumn: range.startCol,
    endLineNumber: range.endLine,
    endColumn: range.endCol
  }
}

export function hasNonWhitespaceText(text: string): boolean {
  return NON_WHITESPACE_RE.test(text)
}

export function resolvePrimaryRangeWithPreflight(
  editorInstance: MonacoPrimarySelectionEditorLike
): {
  readonly model: MonacoPrimarySelectionModelLike
  readonly range: InlineChatLineRange
  readonly monacoRange: ReturnType<typeof toMonacoIRange>
  readonly valueLength: number
} | null {
  const model = editorInstance.getModel()
  if (!model) {
    return null
  }
  const selection = editorInstance.getSelection?.()
  if (!selection || selection.isEmpty()) {
    return null
  }
  const range = normalizeMonacoPrimarySelectionRange(
    selection,
    model.getLineCount(),
    (lineNumber) => model.getLineMaxColumn(lineNumber)
  )
  if (!range) {
    return null
  }
  const monacoRange = toMonacoIRange(range)
  // Every UTF-16 code unit encodes to >= 1 UTF-8 byte, so char length > 1 MiB guarantees > 1 MiB UTF-8.
  const valueLength = model.getValueLengthInRange(monacoRange)
  if (valueLength <= 0 || valueLength > MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES) {
    return null
  }
  return { model, range, monacoRange, valueLength }
}

/**
 * O(1)/bounded cursor-tick preflight: independent of line count and line length.
 * Never calls `getLineContent`, never walks lines, and only slices small ranges (<= 4 KiB).
 * Larger selections defer exact whitespace & UTF-8 checks to settle, context menu, and activation.
 */
export function hasFastMonacoPrimaryInlineChatSelection(
  editorInstance: MonacoPrimarySelectionEditorLike
): boolean {
  const preflight = resolvePrimaryRangeWithPreflight(editorInstance)
  if (!preflight) {
    return false
  }
  if (preflight.valueLength <= CURSOR_TICK_BOUNDED_PROBE_MAX_CHARS) {
    return hasNonWhitespaceText(preflight.model.getValueInRange(preflight.monacoRange))
  }
  return true
}

/**
 * Exact bounded check for settled floating offers and context-menu opens: preflights
 * `getValueLengthInRange <= 1 MiB`, uses bounded `getValueInRange` (never line-wide reads),
 * enforces exact non-whitespace and 1 MiB UTF-8 limits, and skips DOM layout / AST work.
 */
export function hasValidMonacoPrimaryInlineChatSelection(
  editorInstance: MonacoPrimarySelectionEditorLike
): boolean {
  const preflight = resolvePrimaryRangeWithPreflight(editorInstance)
  if (!preflight) {
    return false
  }
  const selectedRawText = preflight.model.getValueInRange(preflight.monacoRange)
  return (
    hasNonWhitespaceText(selectedRawText) &&
    isUtf8ByteLengthWithinLimit(selectedRawText, MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES)
  )
}
