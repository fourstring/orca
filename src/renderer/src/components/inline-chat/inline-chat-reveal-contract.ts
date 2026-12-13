import type {
  InlineChatLineRange,
  InlineChatViewTarget,
  ResolvedInlineAnchor
} from '../../../../shared/inline-chat/inline-chat-types'
import { useAppStore } from '@/store/index'
import type { InlineChatSurfaceKind } from '@/store/slices/inline-chat/inline-chat-store-types'
import type { InlineChatDiffSide } from './inline-chat-diff-side-merge'

export type InlineChatRevealAnchorSide = InlineChatDiffSide

/**
 * Frozen cross-surface reveal request emitted by `InlineChatFileDrawer` (and reusable section
 * drawers) when navigating to an anchor. Downstream views (T4.1 Diff / CombinedDiff with
 * `hideUnchangedRegions` & virtualized sections, T4.2b Rich Markdown & virtualized Preview)
 * supply their own `onRevealAnchor` handler without changing shared drawer internals.
 */
export type InlineChatRevealAnchorRequest = {
  readonly anchor: ResolvedInlineAnchor
  /** Effective 1-based line/column range to reveal (projected range when anchored, else `anchor.originalRange`). */
  readonly range: InlineChatLineRange
  /** Owning `OpenFile.id` when hosted in an editor tab, or `null` (e.g. PR diff). */
  readonly fileId: string | null
  /** Pane / split scope id (`viewStateId`) so split panes reveal only the owning pane. */
  readonly viewStateId: string | null
  /** Absolute file path when hosted in an `OpenFile` tab (used by `PendingEditorReveal`). */
  readonly filePath: string | null
  /** Repo/workspace-relative POSIX path for the target side. */
  readonly relativePath: string
  /** Target surface kind (`monaco-file`, `monaco-diff-original`, `monaco-diff-modified`, `rich-markdown`, `markdown-preview`). */
  readonly surfaceKind: InlineChatSurfaceKind
  /** 4-state `InlineChatViewTarget` of the side being revealed. */
  readonly viewTarget: InlineChatViewTarget
  /** Diff side for Diff/Changes/CombinedDiff surfaces, or `null` for single-document surfaces. */
  readonly side: InlineChatRevealAnchorSide | null
  /** Optional multi-section key (e.g. CombinedDiff section id in T4.1) for virtualized routing/expansion. */
  readonly sectionKey: string | null
  /** Whether the target view should expand collapsed unchanged regions or folded sections before revealing. */
  readonly expandHiddenRegions: boolean
  /** True when opened from Unified Diff's Original / Deleted lines group (inline highlight needs side-by-side). */
  readonly isUnifiedOriginalOnly: boolean
  /** Optional thread id opened alongside this reveal. */
  readonly threadId: string | null
}

export type InlineChatRevealAnchorOutcome =
  | { readonly handled: true }
  | {
      readonly handled: false
      readonly reason?: 'unanchored' | 'unavailable' | 'requires-side-by-side'
    }

/**
 * Frozen reusable cross-surface reveal contract.
 * Downstream views may complete synchronously or asynchronously (e.g. after expanding a
 * collapsed CombinedDiff section or waiting for virtualized Markdown blocks to mount).
 */
export type InlineChatRevealAnchorHandler = (
  request: InlineChatRevealAnchorRequest
) =>
  | Promise<InlineChatRevealAnchorOutcome | boolean | void>
  | InlineChatRevealAnchorOutcome
  | boolean
  | void

export type BuildInlineChatRevealAnchorRequestInput = {
  readonly anchor: ResolvedInlineAnchor
  readonly fileId: string | null
  readonly viewStateId: string | null
  readonly filePath: string | null
  readonly relativePath: string
  readonly surfaceKind: InlineChatSurfaceKind
  readonly viewTarget: InlineChatViewTarget
  readonly side: InlineChatRevealAnchorSide | null
  readonly sectionKey?: string | null
  readonly expandHiddenRegions?: boolean
  readonly isUnifiedOriginalOnly?: boolean
  readonly threadId?: string | null
}

export function getInlineChatRevealRange(anchor: ResolvedInlineAnchor): InlineChatLineRange {
  if (anchor.resolution.kind === 'anchored') {
    return {
      startLine: anchor.resolution.currentStartLine,
      startCol: anchor.resolution.currentStartCol,
      endLine: anchor.resolution.currentEndLine,
      endCol: anchor.resolution.currentEndCol
    }
  }
  return anchor.originalRange
}

export function buildInlineChatRevealAnchorRequest(
  input: BuildInlineChatRevealAnchorRequestInput
): InlineChatRevealAnchorRequest {
  return {
    anchor: input.anchor,
    range: getInlineChatRevealRange(input.anchor),
    fileId: input.fileId,
    viewStateId: input.viewStateId,
    filePath: input.filePath,
    relativePath: input.relativePath,
    surfaceKind: input.surfaceKind,
    viewTarget: input.viewTarget,
    side: input.side,
    sectionKey: input.sectionKey ?? null,
    expandHiddenRegions: input.expandHiddenRegions ?? true,
    isUnifiedOriginalOnly: input.isUnifiedOriginalOnly ?? false,
    threadId: input.threadId ?? null
  }
}

export function normalizeInlineChatRevealOutcome(
  result: InlineChatRevealAnchorOutcome | boolean | void
): InlineChatRevealAnchorOutcome {
  if (result === false) {
    return { handled: false, reason: 'unavailable' }
  }
  if (result === true || result === undefined) {
    return { handled: true }
  }
  return result
}

let ordinaryRevealSequence = 0

function computeOrdinaryRevealMatchLength(range: InlineChatLineRange): number {
  if (range.startLine !== range.endLine) {
    return 0
  }
  return Math.max(0, range.endCol - range.startCol)
}

/**
 * Default ordinary-file navigation using Orca's existing `PendingEditorReveal` pipeline.
 * Scoped to `fileId` + `viewStateId` so split panes never steal or misroute reveals.
 */
export function revealOrdinaryEditorInlineChatAnchor(
  request: InlineChatRevealAnchorRequest
): InlineChatRevealAnchorOutcome {
  if (request.anchor.resolution.kind !== 'anchored') {
    return { handled: false, reason: 'unanchored' }
  }
  if (request.surfaceKind !== 'monaco-file' || !request.filePath) {
    return { handled: false, reason: 'unavailable' }
  }
  const store = useAppStore.getState()
  if (typeof store.setPendingEditorReveal !== 'function') {
    return { handled: false, reason: 'unavailable' }
  }
  if (
    request.fileId !== null &&
    Array.isArray(store.openFiles) &&
    !store.openFiles.some((file) => file.id === request.fileId)
  ) {
    return { handled: false, reason: 'unavailable' }
  }

  const nextReveal = {
    filePath: request.filePath,
    ...(request.fileId ? { fileId: request.fileId } : {}),
    ...(request.viewStateId ? { viewStateId: request.viewStateId } : {}),
    line: Math.max(1, request.range.startLine),
    column: Math.max(1, request.range.startCol),
    matchLength: computeOrdinaryRevealMatchLength(request.range),
    canApply: () => {
      if (request.fileId === null) {
        return true
      }
      const liveFiles = useAppStore.getState().openFiles
      return !Array.isArray(liveFiles) || liveFiles.some((file) => file.id === request.fileId)
    }
  }

  const token = ++ordinaryRevealSequence
  if (store.pendingEditorReveal !== null) {
    // Clear first so repeating a reveal to the same coordinates still triggers Monaco's reveal effect.
    store.setPendingEditorReveal(null)
    queueMicrotask(() => {
      if (token !== ordinaryRevealSequence) {
        return
      }
      if (nextReveal.canApply()) {
        useAppStore.getState().setPendingEditorReveal(nextReveal)
      }
    })
    return { handled: true }
  }

  store.setPendingEditorReveal(nextReveal)
  return { handled: true }
}
