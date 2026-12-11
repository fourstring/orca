import {
  computeConservativeLineDiffHunks,
  mapLineRangeThroughHunks,
  splitNormalizedLines,
  type ConservativeLineDiffOptions
} from '../../../../shared/inline-chat/git-hunk-line-mapper'
import type {
  InlineChatLineDiffHunk,
  InlineChatLineRange,
  InlineChatUnanchoredReason,
  ResolvedInlineAnchor,
  ResolveInlineChatsForFileResult
} from '../../../../shared/inline-chat/inline-chat-types'
import type { InlineChatDiffSide } from './inline-chat-diff-side-merge'
import {
  buildInlineChatDirtyBufferPayload,
  type BuildInlineChatDirtyBufferPayloadInput
} from './inline-chat-dirty-buffer-payload'
import {
  relocateAnchorByHashAndContextInBrowser,
  type InlineChatBrowserWindowHashCache
} from './inline-chat-fingerprint-relocation'

export { buildInlineChatDirtyBufferPayload, type BuildInlineChatDirtyBufferPayloadInput }

const DEFAULT_RELOCATION_BUDGET_MS = 50
const REPLACEMENT_CHAR = '\uFFFD'

export type InlineChatFileBaselineLike = {
  content: string
  isBinary: boolean
}

export type InlineChatDiffBaselineLike = {
  originalContent: string
  modifiedContent: string
  originalIsBinary: boolean
  modifiedIsBinary: boolean
}

export type ProjectInlineChatAnchorsInput = {
  resolution: ResolveInlineChatsForFileResult
  baselineText: string | null | undefined
  liveText: string | null | undefined
  diffOptions?: ConservativeLineDiffOptions
}

export function resolveInlineChatFileBaselineText(
  fileContent: InlineChatFileBaselineLike | null | undefined
): string | null {
  return fileContent && !fileContent.isBinary ? fileContent.content : null
}

export function resolveInlineChatDiffBaselineText(
  diffContent: InlineChatDiffBaselineLike | null | undefined,
  side: InlineChatDiffSide
): string | null {
  if (!diffContent) {
    return null
  }
  if (side === 'original') {
    return diffContent.originalIsBinary ? null : diffContent.originalContent
  }
  return diffContent.modifiedIsBinary ? null : diffContent.modifiedContent
}

function unanchoredReasonForAnchorKind(
  anchorKind: ResolvedInlineAnchor['anchorKind']
): InlineChatUnanchoredReason {
  if (anchorKind === 'folder') {
    return 'folder-content-changed'
  }
  return anchorKind === 'uncommitted' ? 'uncommitted-modified' : 'modified-in-working-tree'
}

function withProjectedAnchoredRange(
  anchor: ResolvedInlineAnchor,
  range: InlineChatLineRange
): ResolvedInlineAnchor {
  if (
    anchor.resolution.kind === 'anchored' &&
    anchor.resolution.currentStartLine === range.startLine &&
    anchor.resolution.currentStartCol === range.startCol &&
    anchor.resolution.currentEndLine === range.endLine &&
    anchor.resolution.currentEndCol === range.endCol
  ) {
    return anchor
  }
  return {
    ...anchor,
    resolution: {
      kind: 'anchored',
      currentStartLine: range.startLine,
      currentStartCol: range.startCol,
      currentEndLine: range.endLine,
      currentEndCol: range.endCol
    }
  }
}

function withProjectedUnanchored(
  anchor: ResolvedInlineAnchor,
  reason: InlineChatUnanchoredReason
): ResolvedInlineAnchor {
  if (anchor.resolution.kind === 'unanchored' && anchor.resolution.reason === reason) {
    return anchor
  }
  return { ...anchor, resolution: { kind: 'unanchored', reason } }
}

type BufferProjectionContext = {
  baselineLineCount: number
  liveLines: readonly string[]
  hunks: readonly InlineChatLineDiffHunk[]
  hasLossyOrNul: boolean
  hasNul: boolean
  windowHashCache: InlineChatBrowserWindowHashCache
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
    if (context.hasLossyOrNul || baselineRange.endLine > context.baselineLineCount) {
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
    !context.hasLossyOrNul && baselineRange.endLine <= context.baselineLineCount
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
        span: baselineRange.endLine - baselineRange.startLine + 1,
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
  const windowHashCache: InlineChatBrowserWindowHashCache = new Map()
  const relocationBudgetMs = diffOptions?.timeoutMs ?? DEFAULT_RELOCATION_BUDGET_MS
  const relocationDeadlineMs = relocationBudgetMs <= 0 ? 0 : Date.now() + relocationBudgetMs
  const context: BufferProjectionContext = {
    baselineLineCount: baselineLines.length,
    liveLines,
    hunks,
    hasLossyOrNul,
    hasNul,
    windowHashCache,
    relocationDeadlineMs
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
    if (
      !hasNul &&
      anchor.anchorKind === 'folder' &&
      anchor.resolution.kind === 'unanchored' &&
      anchor.resolution.reason === 'folder-content-changed' &&
      anchor.selectedLinesSha256
    ) {
      const relocated = relocateAnchorByHashAndContextInBrowser(
        liveLines,
        {
          originalStartLine: anchor.originalRange.startLine,
          startCol: anchor.originalRange.startCol,
          endCol: anchor.originalRange.endCol,
          span: anchor.originalRange.endLine - anchor.originalRange.startLine + 1,
          selectedLinesSha256: anchor.selectedLinesSha256,
          contextBefore: anchor.contextBefore ?? '',
          contextAfter: anchor.contextAfter ?? ''
        },
        { windowHashCache, deadlineMs: relocationDeadlineMs }
      )
      if (relocated) {
        changed = true
        nextAnchored.push(withProjectedAnchoredRange(anchor, relocated))
        continue
      }
    }
    nextUnanchored.push(anchor)
  }

  return changed
    ? { ...resolution, anchored: nextAnchored, unanchored: nextUnanchored }
    : resolution
}
