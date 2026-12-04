import type { LspPosition, LspTextEdit } from '../../rpc-contract/lsp/lsp-protocol-primitives'

function computeLineStarts(text: string): number[] {
  const starts = [0]
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code === 13) {
      if (text.charCodeAt(i + 1) === 10) {
        i += 1
      }
      starts.push(i + 1)
    } else if (code === 10) {
      starts.push(i + 1)
    }
  }
  return starts
}

function lineContentEndOffset(text: string, lineStarts: readonly number[], line: number): number {
  if (line + 1 >= lineStarts.length) {
    return text.length
  }
  const nextStart = lineStarts[line + 1]
  if (
    nextStart >= 2 &&
    text.charCodeAt(nextStart - 1) === 10 &&
    text.charCodeAt(nextStart - 2) === 13
  ) {
    return nextStart - 2
  }
  return nextStart - 1
}

function resolveUtf16Offset(
  text: string,
  lineStarts: readonly number[],
  position: LspPosition
): number {
  if (position.line < 0) {
    return 0
  }
  if (position.line >= lineStarts.length) {
    return text.length
  }
  const start = lineStarts[position.line]
  const end = lineContentEndOffset(text, lineStarts, position.line)
  const charOffset = Math.max(0, position.character)
  return Math.min(start + charOffset, end)
}

/**
 * Applies LSP `TextEdit[]` deterministically in UTF-16 reverse range order.
 * Overlapping edits are ignored after the later edit has been applied.
 */
export function applyLspTextEdits(text: string, edits: readonly LspTextEdit[]): string {
  if (edits.length === 0) {
    return text
  }
  const lineStarts = computeLineStarts(text)
  const resolved = edits
    .map((edit, index) => {
      const startOffset = resolveUtf16Offset(text, lineStarts, edit.range.start)
      const endOffset = resolveUtf16Offset(text, lineStarts, edit.range.end)
      return {
        index,
        startOffset: Math.min(startOffset, endOffset),
        endOffset: Math.max(startOffset, endOffset),
        newText: edit.newText
      }
    })
    .sort((a, b) => {
      if (b.startOffset !== a.startOffset) {
        return b.startOffset - a.startOffset
      }
      if (b.endOffset !== a.endOffset) {
        return b.endOffset - a.endOffset
      }
      return b.index - a.index
    })

  const chunks: string[] = []
  let cursor = text.length
  for (const edit of resolved) {
    if (edit.endOffset > cursor) {
      continue
    }
    if (edit.endOffset < cursor) {
      chunks.push(text.slice(edit.endOffset, cursor))
    }
    chunks.push(edit.newText)
    cursor = edit.startOffset
  }
  if (cursor > 0) {
    chunks.push(text.slice(0, cursor))
  }
  return chunks.toReversed().join('')
}
