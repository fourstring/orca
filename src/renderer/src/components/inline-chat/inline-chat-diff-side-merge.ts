import type {
  ResolvedInlineAnchor,
  ResolveInlineChatsForFileResult
} from '../../../../shared/inline-chat/inline-chat-types'

export type InlineChatDiffSide = 'original' | 'modified'

export type MergedDiffInlineAnchor = {
  anchor: ResolvedInlineAnchor
  primarySide: InlineChatDiffSide
  anchoredSides: readonly InlineChatDiffSide[]
}

export type MergedDiffInlineChatResolutions = {
  /** Anchors anchored on the modified side (or both sides, preferring modified). */
  modifiedAnchored: MergedDiffInlineAnchor[]
  /** Anchors anchored ONLY on the original side (e.g. deleted/replaced lines for Unified Diff drawers). */
  originalOnlyAnchored: MergedDiffInlineAnchor[]
  /** All deduplicated anchored entries across both sides (`modifiedAnchored` followed by `originalOnlyAnchored`). */
  anchored: MergedDiffInlineAnchor[]
  /** Deduplicated unanchored entries that are not anchored on either side. */
  unanchored: MergedDiffInlineAnchor[]
  hasHiddenNonAncestorUnanchored: boolean
  renameLimitExceeded: boolean
  renameLookupTimedOut: boolean
}

/**
 * Deduplicate dual-side Diff resolutions (e.g. Unstaged Diff left `index` + right `working-tree`):
 * an anchor anchored on either side is never duplicated into `unanchored`, and anchors present
 * only on the original side are separated into `originalOnlyAnchored` for Unified Diff drawers.
 */
export function mergeInlineChatDiffSideResolutions(input: {
  original: ResolveInlineChatsForFileResult | null | undefined
  modified: ResolveInlineChatsForFileResult | null | undefined
}): MergedDiffInlineChatResolutions {
  const { original, modified } = input
  const originalAnchoredIds = new Set((original?.anchored ?? []).map((anchor) => anchor.anchorId))
  const anchoredIds = new Set<string>()
  const modifiedAnchored: MergedDiffInlineAnchor[] = []
  const originalOnlyAnchored: MergedDiffInlineAnchor[] = []

  for (const anchor of modified?.anchored ?? []) {
    if (anchoredIds.has(anchor.anchorId)) {
      continue
    }
    anchoredIds.add(anchor.anchorId)
    modifiedAnchored.push({
      anchor,
      primarySide: 'modified',
      anchoredSides: originalAnchoredIds.has(anchor.anchorId)
        ? ['modified', 'original']
        : ['modified']
    })
  }

  for (const anchor of original?.anchored ?? []) {
    if (anchoredIds.has(anchor.anchorId)) {
      continue
    }
    anchoredIds.add(anchor.anchorId)
    originalOnlyAnchored.push({
      anchor,
      primarySide: 'original',
      anchoredSides: ['original']
    })
  }

  const unanchoredIds = new Set<string>()
  const unanchored: MergedDiffInlineAnchor[] = []
  for (const anchor of modified?.unanchored ?? []) {
    if (anchoredIds.has(anchor.anchorId) || unanchoredIds.has(anchor.anchorId)) {
      continue
    }
    unanchoredIds.add(anchor.anchorId)
    unanchored.push({ anchor, primarySide: 'modified', anchoredSides: [] })
  }
  for (const anchor of original?.unanchored ?? []) {
    if (anchoredIds.has(anchor.anchorId) || unanchoredIds.has(anchor.anchorId)) {
      continue
    }
    unanchoredIds.add(anchor.anchorId)
    unanchored.push({ anchor, primarySide: 'original', anchoredSides: [] })
  }

  return {
    modifiedAnchored,
    originalOnlyAnchored,
    anchored: [...modifiedAnchored, ...originalOnlyAnchored],
    unanchored,
    hasHiddenNonAncestorUnanchored: Boolean(
      modified?.hasHiddenNonAncestorUnanchored || original?.hasHiddenNonAncestorUnanchored
    ),
    renameLimitExceeded: Boolean(modified?.renameLimitExceeded || original?.renameLimitExceeded),
    renameLookupTimedOut: Boolean(modified?.renameLookupTimedOut || original?.renameLookupTimedOut)
  }
}
