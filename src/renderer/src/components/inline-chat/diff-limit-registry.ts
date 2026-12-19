import type {
  ResolvedInlineAnchor,
  ResolveInlineChatsForFileResult
} from '../../../../shared/inline-chat/inline-chat-types'
import type { InlineChatRevealAnchorOutcome } from './reveal-contract'

export type DiffRevealOwner = {
  getOriginalEditor(): unknown
  getModifiedEditor(): unknown
}

const runningReveals = new WeakMap<DiffRevealOwner, () => void>()

export function cancelDiffReveal(diff: DiffRevealOwner | null): void {
  if (diff) {
    runningReveals.get(diff)?.()
  }
}

export function settleDiffReveal(
  diff: DiffRevealOwner,
  signal: AbortSignal | undefined,
  observe: () => boolean | null
): Promise<InlineChatRevealAnchorOutcome> {
  return new Promise((resolve) => {
    let frame = 0
    const finish = (handled: boolean) => {
      if (runningReveals.get(diff) !== cancel) {
        return
      }
      runningReveals.delete(diff)
      window.cancelAnimationFrame(frame)
      window.clearTimeout(timeout)
      signal?.removeEventListener('abort', cancel)
      resolve(handled ? { handled: true } : { handled: false, reason: 'unavailable' })
    }
    const cancel = () => finish(false)
    const timeout = window.setTimeout(cancel, 5000)
    runningReveals.set(diff, cancel)
    signal?.addEventListener('abort', cancel, { once: true })
    const check = () => {
      try {
        const status = signal?.aborted ? false : observe()
        if (status === null && runningReveals.get(diff) === cancel) {
          frame = window.requestAnimationFrame(check)
        } else {
          finish(status === true)
        }
      } catch {
        cancel()
      }
    }
    check()
  })
}

export type RenderedDiffLimitState = 'limited' | 'unrestricted'

export type RenderedDiffLimitEntry = {
  readonly fileId: string
  readonly viewStateId: string | null
  readonly originalContent: string
  readonly modifiedContent: string
  readonly limited: boolean
}

const entriesByFileId = new Map<string, Map<symbol, RenderedDiffLimitEntry>>()
const listenersByFileId = new Map<string, Set<() => void>>()

function normalizeViewStateId(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? ''
  return trimmed.length > 0 ? trimmed : null
}

function notifyFileListeners(fileId: string): void {
  const listeners = listenersByFileId.get(fileId)
  if (!listeners) {
    return
  }
  for (const listener of Array.from(listeners)) {
    listener()
  }
}

export function publishRenderedDiffLimit(token: symbol, entry: RenderedDiffLimitEntry): void {
  const normalizedViewStateId = normalizeViewStateId(entry.viewStateId)
  let bucket = entriesByFileId.get(entry.fileId)
  const existing = bucket?.get(token)
  if (
    existing &&
    existing.viewStateId === normalizedViewStateId &&
    existing.originalContent === entry.originalContent &&
    existing.modifiedContent === entry.modifiedContent &&
    existing.limited === entry.limited
  ) {
    return
  }
  if (!bucket) {
    bucket = new Map()
    entriesByFileId.set(entry.fileId, bucket)
  }
  bucket.set(token, {
    fileId: entry.fileId,
    viewStateId: normalizedViewStateId,
    originalContent: entry.originalContent,
    modifiedContent: entry.modifiedContent,
    limited: entry.limited
  })
  notifyFileListeners(entry.fileId)
}

export function unpublishRenderedDiffLimit(token: symbol, fileId: string): void {
  const bucket = entriesByFileId.get(fileId)
  if (!bucket || !bucket.delete(token)) {
    return
  }
  if (bucket.size === 0) {
    entriesByFileId.delete(fileId)
  }
  notifyFileListeners(fileId)
}

export function subscribeRenderedDiffLimit(
  fileId: string | null,
  listener: () => void
): () => void {
  if (!fileId) {
    return () => {}
  }
  let listeners = listenersByFileId.get(fileId)
  if (!listeners) {
    listeners = new Set()
    listenersByFileId.set(fileId, listeners)
  }
  listeners.add(listener)
  return () => {
    const active = listenersByFileId.get(fileId)
    if (!active) {
      return
    }
    active.delete(listener)
    if (active.size === 0) {
      listenersByFileId.delete(fileId)
    }
  }
}

/**
 * Look up an active rendered `DiffViewer`'s exact limit classification for the same owner pane
 * and exact `(originalContent, modifiedContent)` string identities.
 */
export function lookupRenderedDiffLimitState(args: {
  readonly fileId: string
  readonly viewStateId: string | null | undefined
  readonly originalContent: string
  readonly modifiedContent: string
}): RenderedDiffLimitState | null {
  const bucket = entriesByFileId.get(args.fileId)
  if (!bucket || bucket.size === 0) {
    return null
  }
  const targetViewStateId = normalizeViewStateId(args.viewStateId)
  let hasScopedEntry = false
  if (targetViewStateId !== null) {
    for (const entry of bucket.values()) {
      if (entry.viewStateId !== null) {
        hasScopedEntry = true
        break
      }
    }
  }
  let matchedUnrestricted = false
  for (const entry of bucket.values()) {
    const scopeMatches =
      targetViewStateId === null ||
      entry.viewStateId === targetViewStateId ||
      (entry.viewStateId === null && !hasScopedEntry)
    if (
      scopeMatches &&
      entry.originalContent === args.originalContent &&
      entry.modifiedContent === args.modifiedContent
    ) {
      if (entry.limited) {
        return 'limited'
      }
      matchedUnrestricted = true
    }
  }
  return matchedUnrestricted ? 'unrestricted' : null
}

export type InlineChatDiffSide = 'original' | 'modified'

export type InlineChatFileBaselineLike = { content: string; isBinary: boolean }
export type InlineChatDiffBaselineLike = {
  originalContent: string
  modifiedContent: string
  originalIsBinary: boolean
  modifiedIsBinary: boolean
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
