import type { WorkspaceIdentity } from './window-claim-types'

export const OWNERSHIP_VIEW_STATE_HANDOFF_CHANNEL = 'ownership:viewStateHandoff' as const
export const OWNERSHIP_QUERY_VIEW_STATE_HANDOFFS_CHANNEL =
  'ownership:queryPendingViewStateHandoffs' as const
export const OWNERSHIP_SETTLE_VIEW_STATE_HANDOFF_CHANNEL =
  'ownership:settleViewStateHandoff' as const

export type TabViewStateDiffStyle = 'inline' | 'side-by-side'

export type TabViewStateKind =
  | 'code'
  | 'diff'
  | 'changes'
  | 'combined-diff'
  | 'markdown-preview'
  | 'markdown-rich'

export type TabViewStateMode =
  | 'edit'
  | 'changes'
  | 'diff'
  | 'combined-diff'
  | 'markdown-preview'
  | 'markdown-rich'
  | 'markdown-source'

export type TabViewStateRef = {
  readonly display: WorkspaceIdentity
  readonly tabId: string
  readonly entityId: string
  readonly kind: TabViewStateKind
  readonly contentKey: string
}

export type MonacoSelectionAnchor = {
  readonly selectionStartLineNumber: number
  readonly selectionStartColumn: number
  readonly positionLineNumber: number
  readonly positionColumn: number
}

export type MonacoFoldRangeAnchor = {
  readonly startLineNumber: number
  readonly endLineNumber: number
}

export type MonacoPaneAnchor = {
  readonly firstVisibleLine?: number
  readonly firstVisibleColumn?: number
  readonly firstVisibleDeltaTop?: number
  readonly scrollLeft?: number
  readonly fallbackScrollTop?: number
  readonly selections?: readonly MonacoSelectionAnchor[]
  readonly foldedRanges?: readonly MonacoFoldRangeAnchor[]
  readonly lineCount?: number
}

export type CodeTabViewAnchor = MonacoPaneAnchor & {
  readonly kind: 'code'
}

export type DiffHunkAnchor = {
  readonly originalStartLine: number
  readonly modifiedStartLine: number
  readonly hunkIndex?: number
}

export type DiffTabViewAnchor = {
  readonly kind: 'diff'
  readonly activeSide: 'original' | 'modified'
  readonly original?: MonacoPaneAnchor
  readonly modified?: MonacoPaneAnchor
  readonly hunkAnchor?: DiffHunkAnchor
}

export type CombinedDiffCollapsedState = {
  readonly defaultCollapsed: boolean
  readonly overrideKeys: readonly string[]
}

export type CombinedDiffTabViewAnchor = {
  readonly kind: 'combined-diff'
  readonly sectionKey: string
  readonly fallbackKeys?: readonly string[]
  readonly sectionOffset: number
  readonly scrollTop: number
  readonly collapsed?: CombinedDiffCollapsedState
}

export type MarkdownTabViewAnchor = {
  readonly kind: 'markdown'
  readonly headingSlug?: string
  readonly headingOccurrence?: number
  readonly sourceLine?: number
  readonly sourceEndLine?: number
  readonly blockOffset?: number
  readonly scrollFraction?: number
  readonly scrollTop?: number
}

export type TabViewStateAnchor =
  | CodeTabViewAnchor
  | DiffTabViewAnchor
  | CombinedDiffTabViewAnchor
  | MarkdownTabViewAnchor

export type TabViewStateSnapshotV1 = {
  readonly ref: TabViewStateRef
  readonly mode: TabViewStateMode
  readonly contentVersion?: string
  readonly diffStyle?: TabViewStateDiffStyle
  readonly anchor?: TabViewStateAnchor
}

export type TabViewStateHandoffEntryV1 = TabViewStateSnapshotV1 & {
  readonly handoffSeq: number
}

export type TabViewStateHandoffV1 = {
  readonly v: 1
  readonly transferId: string
  readonly seq: number
  readonly fromDoc: string
  readonly toDoc: string
  readonly workspaces: readonly WorkspaceIdentity[]
  readonly entries: readonly TabViewStateHandoffEntryV1[]
}

export type TabViewStateSettlement = {
  readonly transferId: string
  readonly seq: number
  readonly display: WorkspaceIdentity
  readonly tabId: string
  readonly outcome: 'consumed' | 'discarded'
}

export type PendingViewStateQueryTab = {
  readonly display: WorkspaceIdentity
  readonly tabId: string
}

export type PendingViewStateQueryRequest = {
  readonly tabs: readonly PendingViewStateQueryTab[]
}

export type PendingViewStateQueryResult =
  | { readonly status: 'none' }
  | { readonly status: 'entries'; readonly handoffs: readonly TabViewStateHandoffV1[] }
