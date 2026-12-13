import { splitNormalizedLines } from './git-hunk-line-mapper'
import type { InlineChatLineRange } from './inline-chat-types'

export function doesInlineChatSelectionMatchLines(
  lines: readonly string[],
  range: InlineChatLineRange,
  selectedRawText: string
): boolean {
  const { startLine, startCol, endLine, endCol } = range
  if (
    ![startLine, startCol, endLine, endCol].every(Number.isInteger) ||
    startLine < 1 ||
    endLine < startLine ||
    endLine > lines.length ||
    startCol < 1 ||
    endCol < 1 ||
    (startLine === endLine && endCol <= startCol) ||
    startCol - 1 > lines[startLine - 1].length ||
    endCol - 1 > lines[endLine - 1].length
  ) {
    return false
  }
  const selected = selectedRawText.replaceAll('\r\n', '\n').split('\n')
  if (selected.length !== endLine - startLine + 1) {
    return false
  }
  return selected.every((text, offset) => {
    const line = startLine + offset
    return (
      text ===
      lines[line - 1].slice(
        line === startLine ? startCol - 1 : 0,
        line === endLine ? endCol - 1 : undefined
      )
    )
  })
}

export function doesInlineChatSelectionMatchBufferText(
  bufferText: string,
  range: InlineChatLineRange,
  selectedRawText: string
): boolean {
  return doesInlineChatSelectionMatchLines(splitNormalizedLines(bufferText), range, selectedRawText)
}
