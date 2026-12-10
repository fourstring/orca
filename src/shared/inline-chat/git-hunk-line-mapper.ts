import {
  computeConservativeLineDiffHunksFromLines,
  type ConservativeLineDiffOptions
} from './git-hunk-line-mapper-diff'
import type { InlineChatLineDiffHunk, InlineChatLineRange } from './inline-chat-types'

const UNIFIED_ZERO_HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/
const BINARY_FILES_DIFFER_RE = /^Binary files .+ differ$/

/**
 * Canonical `git` arguments for `-U0` text diffs required to preserve one-way soundness with
 * `computeConservativeLineDiffHunks` (notably `--diff-algorithm=myers`, `--no-indent-heuristic`,
 * and `--ignore-cr-at-eol`). Append `<revA>:<pathA> <revB>:<pathB>` or `--no-index -- <old> <new>`.
 */
export const GIT_UNIFIED_ZERO_DIFF_ARGS = [
  '-c',
  'core.quotePath=false',
  'diff',
  '-U0',
  '--text',
  '--no-renames',
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
  '--diff-algorithm=myers',
  '--no-indent-heuristic',
  '--ignore-cr-at-eol'
] as const

export type LineRangeMappingResult =
  | { kind: 'anchored'; range: InlineChatLineRange }
  | { kind: 'unanchored' }

export type ParsedUnifiedZeroDiff =
  | { kind: 'text'; hunks: InlineChatLineDiffHunk[] }
  | { kind: 'binary-diff' }

type PendingRawHunk = {
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  oldRemaining: number
  newRemaining: number
  removedLines: string[]
  addedLines: string[]
  oldNoNewline: boolean
  newNoNewline: boolean
  lastSide: 'old' | 'new' | null
}

function stripOneTrailingCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line
}

/**
 * Split text into 1-based Git-aligned normalized LF lines: strip a single trailing EOF `\n`
 * (so `""` -> `[]` and `"a\n"` -> `["a"]`), then split on `\n` and strip one trailing `\r` per
 * line without splitting lone interior `\r`. Unlike `splitBlameLines` (which keeps a trailing
 * `""` after EOF `\n` for Monaco's line model), this matches Git's exact line count.
 */
export function splitNormalizedLines(text: string): string[] {
  if (text.length === 0) {
    return []
  }
  const withoutTrailingNewline = text.endsWith('\n') ? text.slice(0, -1) : text
  return withoutTrailingNewline.split('\n').map(stripOneTrailingCr)
}

/**
 * Split text matching `git diff --ignore-cr-at-eol`: strip one `\r` only before `\n`, keeping
 * a bare trailing `\r` on a non-LF-terminated final line distinct just as Git xdiff does.
 */
function splitGitComparableLines(text: string): string[] {
  if (text.length === 0) {
    return []
  }
  if (text.endsWith('\n')) {
    return text.slice(0, -1).split('\n').map(stripOneTrailingCr)
  }
  const rawLines = text.split('\n')
  const lastIndex = rawLines.length - 1
  return rawLines.map((line, index) => (index < lastIndex ? stripOneTrailingCr(line) : line))
}

function finalizeParsedHunk(pending: PendingRawHunk): InlineChatLineDiffHunk | null {
  const { oldStart, oldCount, newStart, newCount, removedLines, addedLines } = pending
  if (removedLines.length !== oldCount || addedLines.length !== newCount) {
    return { oldStart, oldCount, newStart, newCount }
  }
  const firstRemoved =
    oldCount === 0
      ? ''
      : oldCount === 1 && pending.oldNoNewline
        ? removedLines[0]
        : stripOneTrailingCr(removedLines[0])
  const firstAdded =
    newCount === 0
      ? ''
      : newCount === 1 && pending.newNoNewline
        ? addedLines[0]
        : stripOneTrailingCr(addedLines[0])

  if (
    pending.oldNoNewline !== pending.newNoNewline &&
    oldCount === 1 &&
    newCount === 1 &&
    firstRemoved === firstAdded
  ) {
    return null
  }
  if (pending.oldNoNewline && oldCount === 1 && newCount > 1 && firstRemoved === firstAdded) {
    return { oldStart, oldCount: 0, newStart: newStart + 1, newCount: newCount - 1 }
  }
  if (pending.newNoNewline && newCount === 1 && oldCount > 1 && firstRemoved === firstAdded) {
    return { oldStart: oldStart + 1, oldCount: oldCount - 1, newStart, newCount: 0 }
  }
  return { oldStart, oldCount, newStart, newCount }
}

export function parseUnifiedZeroDiffHunks(diffOutput: string): ParsedUnifiedZeroDiff {
  if (diffOutput.length === 0) {
    return { kind: 'text', hunks: [] }
  }
  const hunks: InlineChatLineDiffHunk[] = []
  let pending: PendingRawHunk | null = null
  const rawLines = diffOutput.endsWith('\n')
    ? diffOutput.slice(0, -1).split('\n')
    : diffOutput.split('\n')

  const flushPending = (): void => {
    if (!pending) {
      return
    }
    const normalized = finalizeParsedHunk(pending)
    if (normalized) {
      hunks.push(normalized)
    }
    pending = null
  }

  for (const rawLine of rawLines) {
    if (pending) {
      if (pending.oldRemaining > 0 && rawLine.startsWith('-')) {
        pending.removedLines.push(rawLine.slice(1))
        pending.oldRemaining -= 1
        pending.lastSide = 'old'
        continue
      }
      if (rawLine.startsWith('\\')) {
        if (pending.lastSide === 'old') {
          pending.oldNoNewline = true
        } else if (pending.lastSide === 'new') {
          pending.newNoNewline = true
        }
        continue
      }
      if (pending.newRemaining > 0 && rawLine.startsWith('+')) {
        pending.addedLines.push(rawLine.slice(1))
        pending.newRemaining -= 1
        pending.lastSide = 'new'
        continue
      }
      if (pending.oldRemaining > 0 || pending.newRemaining > 0) {
        continue
      }
    }

    const headerLine = stripOneTrailingCr(rawLine)
    if (headerLine === 'GIT binary patch' || BINARY_FILES_DIFFER_RE.test(headerLine)) {
      return { kind: 'binary-diff' }
    }
    if (headerLine.startsWith('diff --git ')) {
      flushPending()
      continue
    }
    const match = UNIFIED_ZERO_HUNK_HEADER_RE.exec(headerLine)
    if (match) {
      flushPending()
      const oldCount = match[2] === undefined ? 1 : Number(match[2])
      const newCount = match[4] === undefined ? 1 : Number(match[4])
      pending = {
        oldStart: Number(match[1]),
        oldCount,
        newStart: Number(match[3]),
        newCount,
        oldRemaining: oldCount,
        newRemaining: newCount,
        removedLines: [],
        addedLines: [],
        oldNoNewline: false,
        newNoNewline: false,
        lastSide: null
      }
    }
  }

  flushPending()
  return { kind: 'text', hunks }
}

export function mapLineRangeThroughHunks(
  range: InlineChatLineRange,
  hunks: readonly InlineChatLineDiffHunk[]
): LineRangeMappingResult {
  const { startLine, startCol, endLine, endCol } = range
  if (
    !Number.isInteger(startLine) ||
    !Number.isInteger(endLine) ||
    startLine < 1 ||
    endLine < startLine
  ) {
    return { kind: 'unanchored' }
  }
  let offset = 0
  for (const hunk of hunks) {
    if (hunk.oldCount === 0) {
      if (hunk.newCount === 0) {
        continue
      }
      if (hunk.oldStart < startLine) {
        offset += hunk.newCount
      } else if (hunk.oldStart < endLine) {
        return { kind: 'unanchored' }
      }
      continue
    }
    const hunkStart = hunk.oldStart
    const hunkEnd = hunk.oldStart + hunk.oldCount - 1
    if (hunkEnd < startLine) {
      offset += hunk.newCount - hunk.oldCount
    } else if (hunkStart <= endLine) {
      return { kind: 'unanchored' }
    }
  }
  const mappedStartLine = startLine + offset
  if (mappedStartLine < 1) {
    return { kind: 'unanchored' }
  }
  return {
    kind: 'anchored',
    range: {
      startLine: mappedStartLine,
      startCol,
      endLine: endLine + offset,
      endCol
    }
  }
}

export function invertLineDiffHunks(
  hunks: readonly InlineChatLineDiffHunk[]
): InlineChatLineDiffHunk[] {
  return hunks.map((hunk) => ({
    oldStart: hunk.newStart,
    oldCount: hunk.newCount,
    newStart: hunk.oldStart,
    newCount: hunk.oldCount
  }))
}

export function reverseMapLineRangeThroughHunks(
  range: InlineChatLineRange,
  hunks: readonly InlineChatLineDiffHunk[]
): LineRangeMappingResult {
  return mapLineRangeThroughHunks(range, invertLineDiffHunks(hunks))
}

export { computeConservativeLineDiffHunksFromLines, type ConservativeLineDiffOptions }

/**
 * Compute conservative `-U0` line hunks between decoded text strings.
 *
 * Decoding contract: JS compares decoded UTF-16 strings whereas `git diff` compares raw bytes.
 * Callers (`T1.6a`, `T3.2`) must decode both sides identically and losslessly (e.g. UTF-8 with
 * BOM preserved, no line-ending rewriting); if either input contains `U+FFFD` replacement
 * characters from lossy decoding, treat affected anchors conservatively as unanchored.
 */
export function computeConservativeLineDiffHunks(
  oldText: string,
  newText: string,
  options?: ConservativeLineDiffOptions
): InlineChatLineDiffHunk[] {
  if (oldText === newText) {
    return []
  }
  return computeConservativeLineDiffHunksFromLines(
    splitGitComparableLines(oldText),
    splitGitComparableLines(newText),
    options
  )
}

export function mapLineRangeBetweenTexts(
  oldText: string,
  newText: string,
  range: InlineChatLineRange,
  options?: ConservativeLineDiffOptions
): LineRangeMappingResult {
  const oldLines = splitGitComparableLines(oldText)
  if (range.endLine > oldLines.length) {
    return { kind: 'unanchored' }
  }
  if (oldText === newText) {
    return mapLineRangeThroughHunks(range, [])
  }
  const hunks = computeConservativeLineDiffHunksFromLines(
    oldLines,
    splitGitComparableLines(newText),
    options
  )
  return mapLineRangeThroughHunks(range, hunks)
}

export function reverseMapLineRangeBetweenTexts(
  oldText: string,
  newText: string,
  newRange: InlineChatLineRange,
  options?: ConservativeLineDiffOptions
): LineRangeMappingResult {
  const newLines = splitGitComparableLines(newText)
  if (newRange.endLine > newLines.length) {
    return { kind: 'unanchored' }
  }
  if (oldText === newText) {
    return reverseMapLineRangeThroughHunks(newRange, [])
  }
  const hunks = computeConservativeLineDiffHunksFromLines(
    splitGitComparableLines(oldText),
    newLines,
    options
  )
  return reverseMapLineRangeThroughHunks(newRange, hunks)
}
