import type { LspPosition, LspTextEdit } from '../../rpc-contract/lsp/lsp-rpc-contract'

export type Utf16TextEditOutcome = { ok: true; content: string } | { ok: false; reason: string }

type LineTable = {
  readonly lineStarts: readonly number[]
  readonly lineContentEnds: readonly number[]
}

type ResolvedOffsetEdit = {
  readonly index: number
  readonly startOffset: number
  readonly endOffset: number
  readonly newText: string
}

export function detectOriginalLineEnding(content: string): '\r\n' | '\n' | null {
  let crlfCount = 0
  let bareLfCount = 0
  for (let i = 0; i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) {
      if (i > 0 && content.charCodeAt(i - 1) === 13) {
        crlfCount += 1
      } else {
        bareLfCount += 1
      }
    }
  }
  if (crlfCount === 0 && bareLfCount === 0) {
    return null
  }
  return crlfCount >= bareLfCount ? '\r\n' : '\n'
}

export function normalizeLineEndingsToTarget(text: string, targetEol: '\r\n' | '\n'): string {
  if (!text.includes('\n') && !text.includes('\r')) {
    return text
  }
  return text.replace(/\r\n|\r|\n/g, targetEol)
}

function buildUtf16LineTable(content: string): LineTable {
  const lineStarts: number[] = [0]
  const lineContentEnds: number[] = []
  let i = 0
  while (i < content.length) {
    const code = content.charCodeAt(i)
    if (code === 13) {
      lineContentEnds.push(i)
      i += i + 1 < content.length && content.charCodeAt(i + 1) === 10 ? 2 : 1
      lineStarts.push(i)
      continue
    }
    if (code === 10) {
      lineContentEnds.push(i)
      i += 1
      lineStarts.push(i)
      continue
    }
    i += 1
  }
  lineContentEnds.push(content.length)
  return { lineStarts, lineContentEnds }
}

function resolveUtf16PositionOffset(
  table: LineTable,
  textLength: number,
  position: LspPosition
): number | null {
  if (
    !Number.isInteger(position.line) ||
    !Number.isInteger(position.character) ||
    position.line < 0 ||
    position.character < 0
  ) {
    return null
  }
  // LSP 3.17 clamps line numbers at or beyond line count to EOF.
  if (position.line >= table.lineStarts.length) {
    return textLength
  }
  const lineStart = table.lineStarts[position.line]
  const maxChar = table.lineContentEnds[position.line] - lineStart
  // LSP 3.17 clamps character values past the line's UTF-16 length back to EOL.
  return lineStart + Math.min(position.character, maxChar)
}

function splitsUtf16SurrogatePair(text: string, offset: number): boolean {
  if (offset <= 0 || offset >= text.length) {
    return false
  }
  const prev = text.charCodeAt(offset - 1)
  const next = text.charCodeAt(offset)
  return prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff
}

function isOrderedPositionPair(start: LspPosition, end: LspPosition): boolean {
  if (
    !Number.isInteger(start.line) ||
    !Number.isInteger(start.character) ||
    !Number.isInteger(end.line) ||
    !Number.isInteger(end.character) ||
    start.line < 0 ||
    start.character < 0 ||
    end.line < 0 ||
    end.character < 0
  ) {
    return false
  }
  return start.line < end.line || (start.line === end.line && start.character <= end.character)
}

export function validateNonOverlappingLspEdits(
  edits: readonly LspTextEdit[]
): { ok: true } | { ok: false; reason: string } {
  const indexed = edits.map((edit, index) => ({ index, range: edit.range }))
  for (const item of indexed) {
    if (!isOrderedPositionPair(item.range.start, item.range.end)) {
      return { ok: false, reason: `Invalid LSP edit range at edit #${item.index}` }
    }
  }
  if (indexed.length <= 1) {
    return { ok: true }
  }

  indexed.sort(
    (a, b) =>
      a.range.start.line - b.range.start.line ||
      a.range.start.character - b.range.start.character ||
      a.index - b.index
  )

  for (let i = 1; i < indexed.length; i += 1) {
    const prevEnd = indexed[i - 1].range.end
    const currStart = indexed[i].range.start
    if (
      prevEnd.line > currStart.line ||
      (prevEnd.line === currStart.line && prevEnd.character > currStart.character)
    ) {
      return { ok: false, reason: 'Overlapping LSP text edits cannot be applied atomically' }
    }
  }
  return { ok: true }
}

export function applyUtf16TextEditsPreservingEol(
  originalContent: string,
  edits: readonly LspTextEdit[]
): Utf16TextEditOutcome {
  if (edits.length === 0) {
    return { ok: true, content: originalContent }
  }

  // Strip leading UTF-8 BOM before computing line-0 UTF-16 offsets and restore it afterward.
  const hasLeadingBom = originalContent.charCodeAt(0) === 0xfeff
  const body = hasLeadingBom ? originalContent.slice(1) : originalContent
  const detectedEol = detectOriginalLineEnding(body)
  const lineTable = buildUtf16LineTable(body)
  const resolved: ResolvedOffsetEdit[] = []

  for (let index = 0; index < edits.length; index += 1) {
    const edit = edits[index]
    if (!isOrderedPositionPair(edit.range.start, edit.range.end)) {
      return { ok: false, reason: `Invalid LSP edit range at edit #${index}` }
    }
    const startOffset = resolveUtf16PositionOffset(lineTable, body.length, edit.range.start)
    const endOffset = resolveUtf16PositionOffset(lineTable, body.length, edit.range.end)
    if (startOffset === null || endOffset === null || startOffset > endOffset) {
      return { ok: false, reason: `LSP text edit range out of document bounds at edit #${index}` }
    }
    if (splitsUtf16SurrogatePair(body, startOffset) || splitsUtf16SurrogatePair(body, endOffset)) {
      return {
        ok: false,
        reason: `LSP text edit splits a UTF-16 surrogate pair at edit #${index}`
      }
    }
    const normalizedNewText = detectedEol
      ? normalizeLineEndingsToTarget(edit.newText, detectedEol)
      : edit.newText
    resolved.push({ index, startOffset, endOffset, newText: normalizedNewText })
  }

  resolved.sort((a, b) => a.startOffset - b.startOffset || a.index - b.index)

  for (let i = 1; i < resolved.length; i += 1) {
    if (resolved[i - 1].endOffset > resolved[i].startOffset) {
      return { ok: false, reason: 'Overlapping LSP text edits cannot be applied atomically' }
    }
  }

  let result = body
  for (let i = resolved.length - 1; i >= 0; i -= 1) {
    const edit = resolved[i]
    result = result.slice(0, edit.startOffset) + edit.newText + result.slice(edit.endOffset)
  }
  if (hasLeadingBom && result.charCodeAt(0) !== 0xfeff) {
    return { ok: true, content: `\uFEFF${result}` }
  }
  return { ok: true, content: result }
}
