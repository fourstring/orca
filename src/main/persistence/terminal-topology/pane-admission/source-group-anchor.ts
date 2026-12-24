// Main-internal verified parent anchor for same-partition background worker placement; reuses readonly resolveSourceGroup.

import {
  executionHostOfPartition,
  type WorkspaceSessionPartitionId
} from '../../../../shared/workspace-session/teammate-homes-session-partition'
import { workspaceIdentityOf } from '../../../../shared/window-ownership/window-claims'
import { resolveSourceGroup } from '../../../../shared/window-ownership/window-placement'
import type { WorkspaceLayout } from '../../../../shared/workspace-layout/workspace-layout-model'

export type VerifiedSourceGroupParent =
  | { readonly kind: 'agent-session'; readonly entityId: string; readonly tabId?: string }
  | {
      readonly kind: 'terminal'
      readonly leafId: string
      readonly ptyId: string
      readonly tabId?: string
    }

export type SourceGroupAnchorFailureReason =
  | 'partition_mismatch'
  | 'list_mismatch'
  | 'parent_not_live'
  | 'display_mismatch'
  | 'layout_unavailable'
  | 'ambiguous_group'
  | 'missing_tab'
  | 'ambiguous_tab'
  | 'missing_group'
  | 'binding_changed'

export type SourceGroupAnchorResolution =
  | { readonly ok: true; readonly groupId: string; readonly afterTabId: string }
  | { readonly ok: false; readonly reason: SourceGroupAnchorFailureReason }

export type VerifiedSourceGroupAnchor = {
  /** Re-validates live runtime identity at commit time (current PTY incarnation or current /clear session). */
  readonly resolveLiveParent: () => VerifiedSourceGroupParent | null
  /** Initial parent identity used to include parent tab/leaf in sliced layout loads. */
  readonly initialParent: VerifiedSourceGroupParent
  readonly expectedPartition: WorkspaceSessionPartitionId
  readonly expectedList: string
  /** Optional hook to surface the exact refusal reason across generic layout refusal replies. */
  readonly onRefused?: (reason: SourceGroupAnchorFailureReason) => void
  /** Optional hook fired only when this anchored open actually commits in layout storage. */
  readonly onCommitted?: (commit: {
    readonly tabId: string
    readonly groupId: string
    readonly afterTabId?: string
  }) => void
}

export function sourceAnchorSliceIds(anchor: VerifiedSourceGroupAnchor): {
  tabIds: readonly string[]
  leafIds: readonly string[]
} {
  const live = anchor.resolveLiveParent()
  const parents = live ? [anchor.initialParent, live] : [anchor.initialParent]
  const tabIds = new Set<string>()
  const leafIds = new Set<string>()
  for (const parent of parents) {
    if (parent.tabId) {
      tabIds.add(parent.tabId)
    }
    if (parent.kind === 'terminal' && parent.leafId) {
      leafIds.add(parent.leafId)
    }
  }
  return { tabIds: [...tabIds], leafIds: [...leafIds] }
}

/** Re-verifies partition, tab list, live parent instance, and readonly resolveSourceGroup placement at commit time. */
export function resolveAnchoredSourceGroup(
  partition: WorkspaceSessionPartitionId,
  worktreeId: string,
  workspace: WorkspaceLayout | undefined,
  anchor: VerifiedSourceGroupAnchor
): SourceGroupAnchorResolution {
  if (partition !== anchor.expectedPartition) {
    return { ok: false, reason: 'partition_mismatch' }
  }
  if (worktreeId !== anchor.expectedList) {
    return { ok: false, reason: 'list_mismatch' }
  }
  const live = anchor.resolveLiveParent()
  if (!live) {
    return { ok: false, reason: 'parent_not_live' }
  }
  const display = workspaceIdentityOf(executionHostOfPartition(partition), worktreeId)
  const verifiedParent =
    live.kind === 'terminal'
      ? { kind: 'terminal' as const, leafId: live.leafId, ptyId: live.ptyId, display }
      : { kind: 'agent-session' as const, entityId: live.entityId, display }
  return resolveSourceGroup(verifiedParent, { display, layout: workspace })
}
