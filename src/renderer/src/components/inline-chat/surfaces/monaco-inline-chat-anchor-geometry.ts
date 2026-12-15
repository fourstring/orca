import type { editor as monacoEditor, IRange } from 'monaco-editor'
import type { ResolvedInlineAnchor } from '../../../../../shared/inline-chat/inline-chat-types'
import { getInlineChatCopy } from '@/i18n/inline-chat-copy'
import { translate } from '@/i18n/i18n'

export { pickMonacoLineAnchorTarget } from '../inline-chat-drawer-anchor-groups'

export const FALLBACK_MONACO_LINE_HEIGHT_PX = 19
const [REVIEW_LEFT, REVIEW_WIDTH, MIN_W, TARGET_W, MAX_W, MIN_H, MAX_H] = [
  4, 18, 12, 15, 18, 14, 18
]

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
    left: pick(plus.style.left, computed?.left, REVIEW_LEFT),
    width: pick(plus.style.width, computed?.width, REVIEW_WIDTH)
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
      lineHeight * 2 < reviewRight + 1 + TARGET_W ? [1, 2, 3] : [1, 3]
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
  const { glyphMarginLeft, glyphMarginWidth, lineTop, lineHeight, viewportHeight } = args
  if (!Number.isFinite(glyphMarginWidth) || glyphMarginWidth <= 0) {
    return null
  }
  const height = Math.max(MIN_H, Math.min(MAX_H, Math.round(lineHeight - 2)))
  const top = Math.round(lineTop + (lineHeight - height) / 2)
  if (viewportHeight > 0 && (top + height <= 0 || top >= viewportHeight)) {
    return null
  }
  const slotLeft = glyphMarginLeft
  const slotRight = glyphMarginLeft + glyphMarginWidth
  if (args.reviewPlusBounds === null) {
    const width = Math.min(
      glyphMarginWidth,
      Math.min(MAX_W, Math.max(MIN_W, Math.floor(glyphMarginWidth - 2)))
    )
    return width < MIN_W
      ? null
      : {
          left: Math.round(slotLeft + Math.floor((glyphMarginWidth - width) / 2)),
          top,
          width,
          height
        }
  }
  const reviewRight = args.reviewPlusBounds.left + args.reviewPlusBounds.width
  const rightStart = Math.max(slotLeft, reviewRight + (slotRight - reviewRight >= 18 ? 2 : 1))
  const rightAvail = slotRight - rightStart
  const leftAvail = Math.min(slotRight, args.reviewPlusBounds.left - 2) - slotLeft
  const useRight = rightAvail >= leftAvail && rightAvail >= MIN_W
  const avail = useRight ? rightAvail : leftAvail
  if (avail < MIN_W) {
    return null
  }
  const width = Math.min(MAX_W, Math.floor(avail))
  const baseLeft = useRight ? rightStart : slotLeft
  return { left: Math.round(baseLeft + Math.floor((avail - width) / 2)), top, width, height }
}

export type MountedGlyphBadgeEntry = {
  readonly button: HTMLButtonElement
  readonly textNode: Text
  dot: HTMLSpanElement | null
  badge: MonacoInlineChatLineBadge
  contentKey: string
}

export function syncGlyphBadgeEntry(
  entry: MountedGlyphBadgeEntry,
  badge: MonacoInlineChatLineBadge,
  geom: MonacoInlineChatGlyphBadgeGeometry
): void {
  entry.badge = badge
  const { button, textNode } = entry
  for (const prop of ['left', 'top', 'width', 'height'] as const) {
    const val = `${geom[prop]}px`
    if (button.style[prop] !== val) {
      button.style[prop] = val
    }
  }
  const anchorIds = badge.anchors.map((a) => a.anchorId).join(',')
  const nextKey = `${badge.threadCount}\0${badge.pendingState ?? ''}\0${badge.isActive ? 1 : 0}\0${anchorIds}`
  if (entry.contentKey === nextKey) {
    return
  }
  entry.contentKey = nextKey
  const copy = getInlineChatCopy(translate)
  const suffix = badge.pendingState
    ? ` (${badge.pendingState === 'waiting-approval' ? copy.state.waitingApproval : copy.state.working})`
    : ''
  const label = `${copy.drawerTitle}: ${copy.threadCount(badge.threadCount)}${suffix}`
  button.className = `orca-inline-chat-glyph-badge${badge.isActive ? ' orca-inline-chat-glyph-badge-active' : ''}`
  Object.assign(button.dataset, {
    inlineChatGlyphBadge: 'true',
    inlineChatLine: String(badge.lineNumber),
    inlineChatThreadCount: String(badge.threadCount),
    inlineChatAnchorIds: anchorIds
  })
  const setOpt = (key: 'inlineChatPending' | 'inlineChatActive', value: string | null): void => {
    if (value) {
      button.dataset[key] = value
    } else {
      delete button.dataset[key]
    }
  }
  setOpt('inlineChatPending', badge.pendingState)
  setOpt('inlineChatActive', badge.isActive ? 'true' : null)
  button.title = label
  button.setAttribute('aria-label', label)
  const countText = badge.threadCount > 99 ? '99+' : String(badge.threadCount)
  if (textNode.data !== countText) {
    textNode.data = countText
  }
  if (badge.pendingState && !entry.dot) {
    const dot = Object.assign(document.createElement('span'), {
      className: 'orca-inline-chat-glyph-badge-dot'
    })
    dot.setAttribute('aria-hidden', 'true')
    button.appendChild(dot)
    entry.dot = dot
  } else if (!badge.pendingState && entry.dot) {
    entry.dot.remove()
    entry.dot = null
  }
}
