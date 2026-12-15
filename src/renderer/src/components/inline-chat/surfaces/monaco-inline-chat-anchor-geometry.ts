import type { editor as monacoEditor, IRange } from 'monaco-editor'
import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type {
  InlineChatThreadLiveState,
  ResolvedInlineAnchor,
  ResolvedInlineChatThread
} from '../../../../../shared/inline-chat/inline-chat-types'
import type { InlineChatFloatingWindowState } from '@/store/slices/inline-chat/inline-chat-store-types'
import { pickPreferredInlineChatThreadForAnchor } from '../inline-chat-reveal-contract'

export const FALLBACK_MONACO_LINE_HEIGHT_PX = 19
const BADGE_BOUNDS = {
  reviewLeft: 4,
  reviewWidth: 18,
  minWidth: 12,
  targetWidth: 15,
  maxWidth: 18,
  minHeight: 14,
  maxHeight: 18
} as const
const LIVE_STATE_PRIORITY: Record<InlineChatThreadLiveState, number> = {
  idle: 0,
  working: 1,
  'waiting-approval': 2
}

export type MonacoInlineChatAnchorModel = Pick<
  monacoEditor.ITextModel,
  'getLineCount' | 'getLineMaxColumn'
>
export type InlineChatPendingLiveState = 'waiting-approval' | 'working' | null
export type InlineChatReviewPlusBounds = { readonly left: number; readonly width: number }
export type MonacoInlineChatGlyphBadgeGeometry = {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}
export type MonacoInlineChatLineBadge = {
  readonly lineNumber: number
  readonly anchors: readonly ResolvedInlineAnchor[]
  readonly threadCount: number
  readonly pendingState: InlineChatPendingLiveState
  readonly isActive: boolean
}

function clampInt(value: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.max(min, Math.min(max, Math.trunc(value))) : min
}

function parsePositivePx(value: string | null | undefined): number | null {
  const parsed = value ? Number.parseFloat(value) : Number.NaN
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

export function readReviewPlusBounds(
  editorDomNode: HTMLElement
): InlineChatReviewPlusBounds | null {
  const plus = editorDomNode.querySelector('.orca-diff-comment-add-btn')
  if (!(plus instanceof HTMLElement)) {
    return null
  }
  const computed = typeof window !== 'undefined' ? window.getComputedStyle(plus) : null
  const pick = (a: string, b: string | undefined, fallback: number): number =>
    parsePositivePx(a) ?? parsePositivePx(b) ?? fallback
  return {
    left: pick(plus.style.left, computed?.left, BADGE_BOUNDS.reviewLeft),
    width: pick(plus.style.width, computed?.width, BADGE_BOUNDS.reviewWidth)
  }
}

export function recordsTouchReviewPlus(records: readonly MutationRecord[]): boolean {
  const hit = (nodes: NodeList): boolean =>
    Array.from(nodes).some(
      (n) =>
        n instanceof HTMLElement &&
        (n.classList.contains('orca-diff-comment-add-btn') ||
          n.querySelector('.orca-diff-comment-add-btn') !== null)
    )
  return records.some((r) => hit(r.addedNodes) || hit(r.removedNodes))
}

/** Clamp a 1-based anchored range against live model bounds so dirty/stale coordinates never throw. */
export function clampInlineChatAnchorRangeToModel(
  model: MonacoInlineChatAnchorModel,
  resolution: ResolvedInlineAnchor['resolution']
): IRange | null {
  const lineCount = resolution.kind === 'anchored' ? model.getLineCount() : 0
  if (resolution.kind !== 'anchored' || !Number.isInteger(lineCount) || lineCount < 1) {
    return null
  }
  const startLineNumber = clampInt(resolution.currentStartLine, 1, lineCount)
  const endLineNumber = clampInt(resolution.currentEndLine, startLineNumber, lineCount)
  const startMaxCol = Math.max(1, model.getLineMaxColumn(startLineNumber))
  const endMaxCol = Math.max(1, model.getLineMaxColumn(endLineNumber))
  let startColumn = clampInt(resolution.currentStartCol, 1, startMaxCol)
  let endColumn = clampInt(resolution.currentEndCol, 1, endMaxCol)
  if (startLineNumber === endLineNumber && endColumn <= startColumn) {
    startColumn = startMaxCol > 1 ? (startColumn < startMaxCol ? startColumn : startMaxCol - 1) : 1
    endColumn = startMaxCol > 1 ? startColumn + 1 : 1
  }
  return { startLineNumber, startColumn, endLineNumber, endColumn }
}

export function buildMonacoInlineChatDecorations(args: {
  readonly model: MonacoInlineChatAnchorModel
  readonly anchors: readonly ResolvedInlineAnchor[]
  readonly activeAnchorId: string | null
  readonly reviewPlusBounds?: InlineChatReviewPlusBounds | null
  readonly lineHeight?: number
}): monacoEditor.IModelDeltaDecoration[] {
  const { model, anchors, activeAnchorId, reviewPlusBounds = null } = args
  const lineHeight = args.lineHeight ?? FALLBACK_MONACO_LINE_HEIGHT_PX
  const decorations: monacoEditor.IModelDeltaDecoration[] = []
  for (const anchor of anchors) {
    const range = clampInlineChatAnchorRangeToModel(model, anchor.resolution)
    if (!range) {
      continue
    }
    decorations.push({
      range,
      options: {
        inlineClassName:
          activeAnchorId !== null && anchor.anchorId === activeAnchorId
            ? 'inline-chat-anchor-highlight-active'
            : 'inline-chat-anchor-highlight'
      }
    })
  }
  // Reserve a dedicated Monaco glyph lane when the review "+" overlay shares the gutter.
  if (decorations.length > 0 && reviewPlusBounds !== null) {
    const reviewRight = reviewPlusBounds.left + reviewPlusBounds.width
    const spacerRange: IRange = {
      startLineNumber: 1,
      startColumn: 1,
      endLineNumber: 1,
      endColumn: 1
    }
    const lanes: monacoEditor.GlyphMarginLane[] =
      lineHeight * 2 < reviewRight + 1 + BADGE_BOUNDS.targetWidth ? [1, 2, 3] : [1, 3]
    for (const position of lanes) {
      decorations.push({
        range: spacerRange,
        options: {
          glyphMarginClassName: 'orca-inline-chat-glyph-lane-spacer',
          glyphMargin: { position, persistLane: true }
        }
      })
    }
  }
  return decorations
}

export function collectVisibleInlineChatLineBadges(args: {
  readonly model: MonacoInlineChatAnchorModel
  readonly visibleRanges: readonly IRange[]
  readonly anchors: readonly ResolvedInlineAnchor[]
  readonly activeAnchorId: string | null
}): MonacoInlineChatLineBadge[] {
  const { model, visibleRanges, anchors, activeAnchorId } = args
  if (visibleRanges.length === 0 || anchors.length === 0) {
    return []
  }
  const byLine = new Map<
    number,
    { readonly anchor: ResolvedInlineAnchor; readonly range: IRange }[]
  >()
  for (const anchor of anchors) {
    const range = clampInlineChatAnchorRangeToModel(model, anchor.resolution)
    const isVisible =
      range !== null &&
      visibleRanges.some(
        (r) =>
          range.startLineNumber >= r.startLineNumber && range.startLineNumber <= r.endLineNumber
      )
    if (!isVisible || !range) {
      continue
    }
    const group = byLine.get(range.startLineNumber) ?? []
    group.push({ anchor, range })
    byLine.set(range.startLineNumber, group)
  }
  const badges: MonacoInlineChatLineBadge[] = []
  for (const lineNumber of Array.from(byLine.keys()).sort((a, b) => a - b)) {
    const entries = byLine.get(lineNumber) ?? []
    entries.sort(
      (a, b) =>
        a.range.startColumn - b.range.startColumn ||
        a.range.endLineNumber - b.range.endLineNumber ||
        a.range.endColumn - b.range.endColumn ||
        a.anchor.anchorId.localeCompare(b.anchor.anchorId)
    )
    const lineAnchors: ResolvedInlineAnchor[] = []
    let threadCount = 0
    let pendingState: InlineChatPendingLiveState = null
    let isActive = false
    for (const { anchor } of entries) {
      lineAnchors.push(anchor)
      threadCount += anchor.threads.length
      isActive ||= activeAnchorId !== null && anchor.anchorId === activeAnchorId
      for (const thread of anchor.threads) {
        if (thread.liveState === 'waiting-approval') {
          pendingState = 'waiting-approval'
        } else if (thread.liveState === 'working' && pendingState === null) {
          pendingState = 'working'
        }
      }
    }
    if (threadCount > 0) {
      badges.push({ lineNumber, anchors: lineAnchors, threadCount, pendingState, isActive })
    }
  }
  return badges
}

/** Position a glyph badge strictly inside Monaco's glyph margin and disjoint from `.orca-diff-comment-add-btn`. */
export function computeInlineChatGlyphBadgeGeometry(args: {
  readonly glyphMarginLeft: number
  readonly glyphMarginWidth: number
  readonly lineTop: number
  readonly lineHeight: number
  readonly viewportHeight: number
  readonly reviewPlusBounds: InlineChatReviewPlusBounds | null
}): MonacoInlineChatGlyphBadgeGeometry | null {
  const {
    glyphMarginLeft,
    glyphMarginWidth,
    lineTop,
    lineHeight,
    viewportHeight,
    reviewPlusBounds
  } = args
  if (!Number.isFinite(glyphMarginWidth) || glyphMarginWidth <= 0) {
    return null
  }
  const height = Math.max(
    BADGE_BOUNDS.minHeight,
    Math.min(BADGE_BOUNDS.maxHeight, Math.round(lineHeight - 2))
  )
  const top = Math.round(lineTop + (lineHeight - height) / 2)
  if (viewportHeight > 0 && (top + height <= 0 || top >= viewportHeight)) {
    return null
  }
  const slotLeft = glyphMarginLeft
  const slotRight = glyphMarginLeft + glyphMarginWidth
  if (reviewPlusBounds === null) {
    const width = Math.min(
      glyphMarginWidth,
      Math.min(
        BADGE_BOUNDS.maxWidth,
        Math.max(BADGE_BOUNDS.minWidth, Math.floor(glyphMarginWidth - 2))
      )
    )
    return width < BADGE_BOUNDS.minWidth
      ? null
      : {
          left: Math.round(slotLeft + Math.floor((glyphMarginWidth - width) / 2)),
          top,
          width,
          height
        }
  }
  const reviewRight = reviewPlusBounds.left + reviewPlusBounds.width
  const rightStart = Math.max(slotLeft, reviewRight + (slotRight - reviewRight >= 18 ? 2 : 1))
  const rightAvail = slotRight - rightStart
  const leftAvail = Math.min(slotRight, reviewPlusBounds.left - 2) - slotLeft
  const useRight = rightAvail >= leftAvail && rightAvail >= BADGE_BOUNDS.minWidth
  const avail = useRight ? rightAvail : leftAvail
  if (avail < BADGE_BOUNDS.minWidth) {
    return null
  }
  const width = Math.min(BADGE_BOUNDS.maxWidth, Math.floor(avail))
  const baseLeft = useRight ? rightStart : slotLeft
  return { left: Math.round(baseLeft + Math.floor((avail - width) / 2)), top, width, height }
}

export function pickMonacoLineAnchorTarget(
  anchors: readonly ResolvedInlineAnchor[],
  hostId: ExecutionHostId,
  floatingWindow: InlineChatFloatingWindowState | null
): { readonly anchor: ResolvedInlineAnchor; readonly thread: ResolvedInlineChatThread } | null {
  if (floatingWindow?.mode === 'thread' && floatingWindow.hostId === hostId) {
    const activeAnchor = anchors.find((anchor) => anchor.anchorId === floatingWindow.anchorId)
    const activeThread = activeAnchor
      ? pickPreferredInlineChatThreadForAnchor(activeAnchor, hostId, floatingWindow)
      : null
    if (activeAnchor && activeThread) {
      return { anchor: activeAnchor, thread: activeThread }
    }
  }
  let best: {
    readonly anchor: ResolvedInlineAnchor
    readonly thread: ResolvedInlineChatThread
  } | null = null
  for (const anchor of anchors) {
    const thread = pickPreferredInlineChatThreadForAnchor(anchor, hostId, floatingWindow)
    if (!thread) {
      continue
    }
    const isBetter =
      !best ||
      (LIVE_STATE_PRIORITY[thread.liveState] - LIVE_STATE_PRIORITY[best.thread.liveState] ||
        thread.updatedAt - best.thread.updatedAt ||
        thread.createdAt - best.thread.createdAt) > 0
    if (isBetter) {
      best = { anchor, thread }
    }
  }
  return best
}
