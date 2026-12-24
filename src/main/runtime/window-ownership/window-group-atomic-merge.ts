// Shared same-owner merge/fold helper for atomic cross-group pop-out and move-back (WP3D r2 Group 5).

import {
  assignWindowClaim,
  releaseWindowClaims,
  type WindowClaimMutationResult
} from '../../../shared/window-ownership/window-claim-mutations'
import type { ExecutionHostId } from '../../../shared/execution-host/execution-host'
import type {
  GroupWindowClaim,
  WindowClaims,
  WindowOwnershipView,
  WorkspaceIdentity
} from '../../../shared/window-ownership/window-claims'
import type { TransferReason } from '../../../shared/window-ownership/window-ownership-contracts'
import type {
  LayoutGroup,
  WorkspaceLayout
} from '../../../shared/workspace-layout/workspace-layout-model'
import {
  groupClaim,
  noClaimChange,
  runCommit,
  type Committed,
  type GroupTransferContext,
  type HeldInput
} from './window-group-commit'
import { planGroupMove } from './window-group-editor-folds'
import { groupOfTab } from './window-group-ownership'

export function emptyHeldInput(): HeldInput {
  return { byPty: new Map(), delivered: new Set() }
}

export function settlementOf(committed: {
  readonly ok: boolean
  readonly unconfirmed?: true
}): 'committed' | 'aborted' | 'unconfirmed' {
  return committed.ok ? 'committed' : committed.unconfirmed ? 'unconfirmed' : 'aborted'
}

export async function cleanupEmptyGroupBestEffort(
  ctx: GroupTransferContext,
  ws: WorkspaceIdentity,
  workspaceKey: string,
  groupId: string
): Promise<void> {
  try {
    await runCommit(
      ctx,
      ws,
      { type: 'closeEmptyGroup', workspace: workspaceKey, groupId },
      noClaimChange,
      emptyHeldInput(),
      'claim'
    )
  } catch {
    // Best-effort cleanup of unused empty split group.
  }
}

export function releaseWholeGroupsAtomically(
  windows: readonly WindowClaims[],
  entries: readonly { readonly holder: string; readonly claim: GroupWindowClaim }[]
): WindowClaimMutationResult {
  return entries.reduce((result, entry) => {
    const next = releaseWindowClaims(result.windows, entry.holder, entry.claim)
    return {
      windows: next.windows,
      windowsToClose: [...new Set([...result.windowsToClose, ...next.windowsToClose])],
      affectedWindowKeys: [...new Set([...result.affectedWindowKeys, ...next.affectedWindowKeys])]
    }
  }, noClaimChange(windows))
}

export function assignWholeGroupsAtomically(
  windows: readonly WindowClaims[],
  windowKey: string,
  hostId: ExecutionHostId,
  workspaceKey: string,
  groups: readonly LayoutGroup[]
): WindowClaimMutationResult {
  return groups.reduce((result, group) => {
    const next = assignWindowClaim(
      result.windows,
      windowKey,
      groupClaim(hostId, workspaceKey, group.id)
    )
    return {
      windows: next.windows,
      windowsToClose: [...new Set([...result.windowsToClose, ...next.windowsToClose])],
      affectedWindowKeys: [...new Set([...result.affectedWindowKeys, ...next.affectedWindowKeys])]
    }
  }, noClaimChange(windows))
}

export function pickSplittableTab(
  layout: WorkspaceLayout | undefined,
  tabIds: readonly string[],
  fallbackGroupId: string
): { readonly tabId: string; readonly besideGroupId: string } {
  const tabId =
    tabIds.find((id) => {
      const gid = layout ? groupOfTab(layout, id) : undefined
      return (layout?.groups.find((g) => g.id === gid)?.tabOrder.length ?? 0) > 1
    }) ?? tabIds[0]!
  return { tabId, besideGroupId: (layout && groupOfTab(layout, tabId)) || fallbackGroupId }
}

/** Merge and S10-fold `tabIds` into `targetGroupId` under the current owner before any atomic claim change. */
export async function mergeAndFoldTabsIntoGroup(params: {
  readonly ctx: GroupTransferContext
  readonly ws: WorkspaceIdentity
  readonly workspaceKey: string
  readonly targetGroupId: string
  readonly tabIds: readonly string[]
  readonly reason: TransferReason
  readonly liveTarget?: string
  readonly held?: HeldInput
  readonly mutate?: Parameters<typeof runCommit>[3]
  readonly targetView?: () => { windowKey: string; view: WindowOwnershipView }
}): Promise<Committed> {
  const { ctx, ws, targetGroupId, tabIds, reason, liveTarget, targetView } = params
  const layout = ctx.ports.layout.readWorkspace?.(ws)
  if (!layout) {
    return { ok: false, code: 'commit_failed' }
  }
  const command = planGroupMove(layout, targetGroupId, tabIds)
  if (!command) {
    return { ok: false, code: 'commit_failed' }
  }
  return runCommit(
    ctx,
    ws,
    command.moves.length || command.editorFolds?.length ? command : null,
    params.mutate ?? noClaimChange,
    params.held ?? emptyHeldInput(),
    reason,
    { liveTarget, targetView }
  )
}
