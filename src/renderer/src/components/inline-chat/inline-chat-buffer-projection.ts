import {
  computeConservativeLineDiffHunks,
  mapLineRangeThroughHunks,
  splitNormalizedLines,
  type ConservativeLineDiffOptions
} from '../../../../shared/inline-chat/git-hunk-line-mapper'
import type {
  InlineChatLineDiffHunk,
  InlineChatLineRange,
  InlineChatDirtyBufferPayload,
  ResolvedInlineAnchor,
  ResolveInlineChatsForFileResult
} from '../../../../shared/inline-chat/inline-chat-types'
import {
  MAX_INLINE_CHAT_CONTEXT_BYTES,
  MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES,
  MAX_INLINE_CHAT_DIRTY_HUNKS,
  MAX_INLINE_CHAT_SELECTED_LINES
} from '../../../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import {
  clampUtf8TextPrefix,
  clampUtf8TextTail,
  isUtf8ByteLengthWithinLimit,
  measureUtf8ByteLength
} from '../../../../shared/text/utf8-byte-limits'
import {
  INLINE_CHAT_CONTEXT_LINE_COUNT,
  unanchoredReasonForAnchorKind,
  withProjectedAnchoredRange,
  withProjectedUnanchored,
  relocateAnchorByHashAndContextInBrowser,
  type InlineChatBrowserWindowHashCache
} from './inline-chat-fingerprint-relocation'

export {
  resolveInlineChatFileBaselineText,
  resolveInlineChatDiffBaselineText,
  type InlineChatFileBaselineLike,
  type InlineChatDiffBaselineLike
} from './inline-chat-diff-limit-registry'

const DEFAULT_RELOCATION_BUDGET_MS = 50
const REPLACEMENT_CHAR = '\uFFFD'

export type ProjectInlineChatAnchorsInput = {
  resolution: ResolveInlineChatsForFileResult
  baselineText: string | null | undefined
  liveText: string | null | undefined
  diffOptions?: ConservativeLineDiffOptions
}

export type BuildInlineChatDirtyBufferPayloadInput = Omit<
  ProjectInlineChatAnchorsInput,
  'resolution'
> & { range: InlineChatLineRange }

function areSelectedLinesWithinUtf8Limit(lines: readonly string[], maxBytes: number): boolean {
  let remaining = maxBytes - (lines.length - 1)
  for (const line of lines) {
    const measured = measureUtf8ByteLength(line, { stopAfterBytes: remaining })
    if (measured.exceededLimit) {
      return false
    }
    remaining -= measured.byteLength
  }
  return true
}

export function buildInlineChatDirtyBufferPayload(
  input: BuildInlineChatDirtyBufferPayloadInput
): InlineChatDirtyBufferPayload | undefined {
  const { baselineText, liveText, range, diffOptions } = input
  if (liveText == null || liveText === baselineText) {
    return undefined
  }
  if (isUtf8ByteLengthWithinLimit(liveText, MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES)) {
    return { kind: 'full', content: liveText }
  }
  if (baselineText == null) {
    throw new Error(
      'Baseline text is required to build compact hunks for a dirty buffer exceeding 1 MiB'
    )
  }
  const liveLines = splitNormalizedLines(liveText)
  if (
    !Number.isInteger(range.startLine) ||
    !Number.isInteger(range.endLine) ||
    range.startLine < 1 ||
    range.endLine < range.startLine ||
    range.endLine > liveLines.length
  ) {
    throw new Error(
      `Selection range ${range.startLine}-${range.endLine} exceeds buffer line count (${liveLines.length})`
    )
  }
  const selectedLines = liveLines.slice(range.startLine - 1, range.endLine)
  if (
    selectedLines.length > MAX_INLINE_CHAT_SELECTED_LINES ||
    !areSelectedLinesWithinUtf8Limit(selectedLines, MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES)
  ) {
    throw new Error('Selected lines exceed the 1 MiB inline chat dirty buffer limit')
  }
  const beforeStart = Math.max(0, range.startLine - 1 - INLINE_CHAT_CONTEXT_LINE_COUNT)
  const afterEnd = Math.min(liveLines.length, range.endLine + INLINE_CHAT_CONTEXT_LINE_COUNT)
  const rawBefore = liveLines.slice(beforeStart, range.startLine - 1).join('\n')
  const rawAfter = liveLines.slice(range.endLine, afterEnd).join('\n')
  const contextBefore = isUtf8ByteLengthWithinLimit(rawBefore, MAX_INLINE_CHAT_CONTEXT_BYTES)
    ? rawBefore
    : clampUtf8TextTail(rawBefore, MAX_INLINE_CHAT_CONTEXT_BYTES).text
  const contextAfter = isUtf8ByteLengthWithinLimit(rawAfter, MAX_INLINE_CHAT_CONTEXT_BYTES)
    ? rawAfter
    : clampUtf8TextPrefix(rawAfter, MAX_INLINE_CHAT_CONTEXT_BYTES)
  let hunks = computeConservativeLineDiffHunks(baselineText, liveText, diffOptions)
  if (hunks.length > MAX_INLINE_CHAT_DIRTY_HUNKS) {
    const oldCount = splitNormalizedLines(baselineText).length
    const newCount = liveLines.length
    hunks = [{ oldStart: oldCount > 0 ? 1 : 0, oldCount, newStart: newCount > 0 ? 1 : 0, newCount }]
  }
  return { kind: 'hunks', hunks, selectedLines, contextBefore, contextAfter }
}

type BufferProjectionContext = {
  baselineLines: readonly string[]
  liveLines: readonly string[]
  hunks: readonly InlineChatLineDiffHunk[]
  hasLossyOrNul: boolean
  hasNul: boolean
  windowHashCache: InlineChatBrowserWindowHashCache
  baselineWindowHashCache: InlineChatBrowserWindowHashCache
  relocationDeadlineMs: number
}

function projectSingleAnchoredItem(
  anchor: ResolvedInlineAnchor,
  context: BufferProjectionContext
): ResolvedInlineAnchor {
  if (anchor.resolution.kind !== 'anchored') {
    return anchor
  }
  const fallbackReason = unanchoredReasonForAnchorKind(anchor.anchorKind)
  const baselineRange: InlineChatLineRange = {
    startLine: anchor.resolution.currentStartLine,
    startCol: anchor.resolution.currentStartCol,
    endLine: anchor.resolution.currentEndLine,
    endCol: anchor.resolution.currentEndCol
  }

  if (anchor.anchorKind === 'commit') {
    if (context.hasLossyOrNul || baselineRange.endLine > context.baselineLines.length) {
      return withProjectedUnanchored(anchor, fallbackReason)
    }
    const mapped = mapLineRangeThroughHunks(baselineRange, context.hunks)
    return mapped.kind === 'anchored' && mapped.range.endLine <= context.liveLines.length
      ? withProjectedAnchoredRange(anchor, mapped.range)
      : withProjectedUnanchored(anchor, fallbackReason)
  }

  if (context.hasNul) {
    return withProjectedUnanchored(anchor, fallbackReason)
  }
  const hunkMapped =
    !context.hasLossyOrNul && baselineRange.endLine <= context.baselineLines.length
      ? mapLineRangeThroughHunks(baselineRange, context.hunks)
      : ({ kind: 'unanchored' } as const)
  const hunkMappedRange =
    hunkMapped.kind === 'anchored' && hunkMapped.range.endLine <= context.liveLines.length
      ? hunkMapped.range
      : null

  if (anchor.selectedLinesSha256) {
    const relocated = relocateAnchorByHashAndContextInBrowser(
      context.liveLines,
      {
        originalStartLine: anchor.originalRange.startLine,
        startCol: baselineRange.startCol,
        endCol: baselineRange.endCol,
        span: anchor.originalRange.endLine - anchor.originalRange.startLine + 1,
        selectedLinesSha256: anchor.selectedLinesSha256,
        contextBefore: anchor.contextBefore ?? '',
        contextAfter: anchor.contextAfter ?? ''
      },
      {
        windowHashCache: context.windowHashCache,
        deadlineMs: context.relocationDeadlineMs,
        ...(hunkMappedRange ? { hunkMappedStartLine: hunkMappedRange.startLine } : {})
      }
    )
    return relocated
      ? withProjectedAnchoredRange(anchor, relocated)
      : withProjectedUnanchored(anchor, fallbackReason)
  }
  return hunkMappedRange
    ? withProjectedAnchoredRange(anchor, hunkMappedRange)
    : withProjectedUnanchored(anchor, fallbackReason)
}

function tryRecoverUnanchoredInLiveBuffer(
  anchor: ResolvedInlineAnchor,
  context: BufferProjectionContext
): ResolvedInlineAnchor | null {
  if (context.hasNul || !anchor.selectedLinesSha256 || anchor.resolution.kind !== 'unanchored') {
    return null
  }
  const isRecoverableFolder =
    anchor.anchorKind === 'folder' && anchor.resolution.reason === 'folder-content-changed'
  const isRecoverableUncommitted =
    anchor.anchorKind === 'uncommitted' && anchor.resolution.reason === 'uncommitted-modified'
  if (!isRecoverableFolder && !isRecoverableUncommitted) {
    return null
  }
  const relocateInput = {
    originalStartLine: anchor.originalRange.startLine,
    startCol: anchor.originalRange.startCol,
    endCol: anchor.originalRange.endCol,
    span: anchor.originalRange.endLine - anchor.originalRange.startLine + 1,
    selectedLinesSha256: anchor.selectedLinesSha256,
    contextBefore: anchor.contextBefore ?? '',
    contextAfter: anchor.contextAfter ?? ''
  }
  // ResolvedInlineAnchor omits uncommittedState; skip recovery when disk already matches (orphaned tombstone).
  if (
    isRecoverableUncommitted &&
    relocateAnchorByHashAndContextInBrowser(context.baselineLines, relocateInput, {
      windowHashCache: context.baselineWindowHashCache,
      deadlineMs: context.relocationDeadlineMs,
      hunkMappedStartLine: anchor.originalRange.startLine
    }) !== null
  ) {
    return null
  }
  const relocated = relocateAnchorByHashAndContextInBrowser(context.liveLines, relocateInput, {
    windowHashCache: context.windowHashCache,
    deadlineMs: context.relocationDeadlineMs
  })
  return relocated ? withProjectedAnchoredRange(anchor, relocated) : null
}

/**
 * Synchronously project server-resolved anchors from a clean baseline (`fileContents` or
 * editable Diff `diffContents`) onto the live unsaved buffer (`editBuffers`).
 */
export function projectInlineChatAnchorsForBuffer(
  input: ProjectInlineChatAnchorsInput
): ResolveInlineChatsForFileResult {
  const { resolution, baselineText, liveText, diffOptions } = input
  if (
    baselineText === null ||
    baselineText === undefined ||
    liveText === null ||
    liveText === undefined ||
    liveText === baselineText
  ) {
    return resolution
  }
  if (resolution.anchored.length === 0 && resolution.unanchored.length === 0) {
    return resolution
  }

  const hasNul = baselineText.includes('\0') || liveText.includes('\0')
  const hasLossyOrNul =
    hasNul || baselineText.includes(REPLACEMENT_CHAR) || liveText.includes(REPLACEMENT_CHAR)
  const baselineLines = splitNormalizedLines(baselineText)
  const liveLines = splitNormalizedLines(liveText)
  const hunks = hasLossyOrNul
    ? []
    : computeConservativeLineDiffHunks(baselineText, liveText, diffOptions)
  const relocationBudgetMs = diffOptions?.timeoutMs ?? DEFAULT_RELOCATION_BUDGET_MS
  const context: BufferProjectionContext = {
    baselineLines,
    liveLines,
    hunks,
    hasLossyOrNul,
    hasNul,
    windowHashCache: new Map(),
    baselineWindowHashCache: new Map(),
    relocationDeadlineMs: relocationBudgetMs <= 0 ? 0 : Date.now() + relocationBudgetMs
  }

  const nextAnchored: ResolvedInlineAnchor[] = []
  const nextUnanchored: ResolvedInlineAnchor[] = []
  let changed = false

  for (const anchor of resolution.anchored) {
    const projected = projectSingleAnchoredItem(anchor, context)
    if (projected !== anchor) {
      changed = true
    }
    if (projected.resolution.kind === 'anchored') {
      nextAnchored.push(projected)
    } else {
      nextUnanchored.push(projected)
    }
  }

  for (const anchor of resolution.unanchored) {
    const recovered = tryRecoverUnanchoredInLiveBuffer(anchor, context)
    if (recovered) {
      changed = true
      nextAnchored.push(recovered)
      continue
    }
    nextUnanchored.push(anchor)
  }

  return changed
    ? { ...resolution, anchored: nextAnchored, unanchored: nextUnanchored }
    : resolution
}
