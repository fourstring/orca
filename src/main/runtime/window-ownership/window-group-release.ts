// Tabs going back to the window that draws their workspace (§6.2): Move back, release, or closing a tab window.

import { releaseWindowClaims } from '../../../shared/window-ownership/window-claim-mutations'
import {
  workspaceIdentityOf,
  type GroupWindowClaim,
  type WorkspaceIdentity
} from '../../../shared/window-ownership/window-claims'
import { ownerOfGroup } from '../../../shared/window-ownership/window-group-claims'
import { moveBackCommand } from '../../../shared/window-ownership/window-group-layout-moves'
import type { TransferReason } from '../../../shared/window-ownership/window-ownership-contracts'
import type { WorkspaceLayout } from '../../../shared/workspace-layout/workspace-layout-model'
import {
  claimedGroupsOf,
  finishHeld,
  noClaimChange,
  ownerOfWorkspace,
  quiesceTabs,
  reportQuiesceTabsFailure,
  runCommit,
  moveSteps,
  type CommitExtra,
  type Committed,
  type GroupTransferContext,
  type HeldInput
} from './window-group-commit'
import { groupOfTab, ownershipLevelsOf } from './window-group-ownership'
import {
  atomicMoveBackAcrossGroups,
  atomicSplitTabsBack,
  releaseWholeGroupsAtomically,
  settlementOf
} from './window-group-atomic-moves'

/**
 * §6.2/S8: claimed tabs go back to the workspace's owner. A window's lone popped-out group returns into
 * its origin strip; any other whole group stays where it is in the tree and only its claim drops; part of
 * a group splits off beside it, unclaimed.
 */
export async function moveBack(
  ctx: GroupTransferContext,
  ws: WorkspaceIdentity,
  tabIds: readonly string[],
  held: HeldInput,
  reason: TransferReason,
  extra: CommitExtra = {}
): Promise<Committed> {
  const { state, ports } = ctx
  const claimed = state.appliedGroups.get(ws)
  const initial = ports.layout.readWorkspace?.(ws)
  if (!initial || !claimed) {
    return { ok: false, code: 'commit_failed' }
  }
  // A window holding several groups returns them where they are (S8); only a lone group goes home.
  const heldAtStart = new Map<string, GroupWindowClaim[]>()
  for (const holder of new Set(claimed.values())) {
    heldAtStart.set(holder, claimedGroupsOf(state, holder))
  }
  const byGroup = new Map<string, string[]>()
  for (const tabId of tabIds) {
    const groupId = groupOfTab(initial, tabId)
    if (groupId && claimed.has(groupId)) {
      byGroup.set(groupId, [...(byGroup.get(groupId) ?? []), tabId])
    }
  }
  if (byGroup.size > 1) {
    const wholeEntries: { holder: string; claim: GroupWindowClaim }[] = []
    let allWhole = true
    for (const [groupId, moving] of byGroup) {
      const group = initial.groups.find((candidate) => candidate.id === groupId)
      const holder = claimed.get(groupId)
      const claim = holder
        ? claimedGroupsOf(state, holder).find((candidate) => candidate.groupId === groupId)
        : undefined
      if (!group || !holder || !claim || !group.tabOrder.every((id) => moving.includes(id))) {
        allWhole = false
        break
      }
      wholeEntries.push({ holder, claim })
    }
    if (allWhole && wholeEntries.length > 0) {
      return runCommit(
        ctx,
        ws,
        null,
        (windows) => releaseWholeGroupsAtomically(windows, wholeEntries),
        held,
        reason,
        extra
      )
    }
    const holders = [...new Set([...byGroup.keys()].map((id) => claimed.get(id)).filter(Boolean))]
    const firstGroupId = byGroup.keys().next().value
    const firstHolder = firstGroupId ? claimed.get(firstGroupId) : undefined
    const claims = firstHolder ? claimedGroupsOf(state, firstHolder) : []
    const firstClaim = firstGroupId ? claims.find((c) => c.groupId === firstGroupId) : undefined
    if (
      firstGroupId &&
      firstClaim &&
      (ports.layout.supportsEmptyGroups?.(ws) || holders.length === 1)
    ) {
      const wholeId =
        holders.length === 1 && firstHolder
          ? [...byGroup.entries()].find(([gid, m]) =>
              initial.groups.find((g) => g.id === gid)?.tabOrder.every((id) => m.includes(id))
            )?.[0]
          : undefined
      return atomicMoveBackAcrossGroups({
        ctx,
        ws,
        held,
        reason,
        workspaceKey: firstClaim.workspaceKey,
        besideGroupId: firstGroupId,
        tabIds: [...byGroup.values()].flat(),
        ...(holders.length === 1 && firstHolder ? { holder: firstHolder, firstClaim } : {}),
        ...(wholeId ? { wholeClaim: claims.find((c) => c.groupId === wholeId) } : {})
      })
    }
  }
  for (const [groupId, moving] of byGroup) {
    const layout = ports.layout.readWorkspace?.(ws) ?? initial
    const group = layout.groups.find((candidate) => candidate.id === groupId)
    const holder = state.appliedGroups.get(ws)?.get(groupId)
    const claim = holder
      ? claimedGroupsOf(state, holder).find((candidate) => candidate.groupId === groupId)
      : undefined
    if (!group || !holder || !claim) {
      continue
    }
    const committed = group.tabOrder.every((id) => moving.includes(id))
      ? await moveWholeGroupBack(
          ctx,
          ws,
          layout,
          holder,
          claim,
          heldAtStart.get(holder) ?? [],
          held,
          reason,
          extra
        )
      : await splitTabsBack(ctx, ws, layout, holder, claim, moving, held, reason)
    if (!committed.ok) {
      return committed
    }
  }
  return { ok: true }
}

async function moveWholeGroupBack(
  ctx: GroupTransferContext,
  ws: WorkspaceIdentity,
  layout: WorkspaceLayout,
  holder: string,
  claim: GroupWindowClaim,
  holderClaims: readonly GroupWindowClaim[],
  held: HeldInput,
  reason: TransferReason,
  extra: CommitExtra
): Promise<Committed> {
  const receiver = ownerOfWorkspace(ctx.state, ws)
  const command = moveBackCommand(
    { workspaces: { [claim.workspaceKey]: layout } },
    holderClaims,
    (groupId) => ownerOfGroup(ownershipLevelsOf(ctx.state), ws, groupId) === receiver
  )
  // The emptied group leaves the layout, so the commit's prune drops its claim.
  const returned = command
    ? await runCommit(ctx, ws, command, noClaimChange, held, reason, extra)
    : undefined
  if (returned && returned.reply?.ok !== false) {
    return returned
  }
  // No origin strip, or it refused the tabs (it shows the file again): they show where they are.
  return runCommit(
    ctx,
    ws,
    null,
    (windows) => releaseWindowClaims(windows, holder, claim),
    held,
    reason,
    extra
  )
}

/**
 * Part of a group goes back. With a `returnTo` strip the receiver draws, the tabs go into it (no split the
 * user did not make); otherwise they split off beside the group, unclaimed.
 */
async function splitTabsBack(
  ctx: GroupTransferContext,
  ws: WorkspaceIdentity,
  layout: WorkspaceLayout,
  holder: string,
  claim: GroupWindowClaim,
  moving: readonly string[],
  held: HeldInput,
  reason: TransferReason
): Promise<Committed> {
  const { workspaceKey, groupId, returnTo } = claim
  const receiver = ownerOfWorkspace(ctx.state, ws)
  const origin = returnTo && layout.groups.find((group) => group.id === returnTo.groupId)
  if (origin && ownerOfGroup(ownershipLevelsOf(ctx.state), ws, origin.id) === receiver) {
    const before = returnTo.beforeTabId && origin.tabOrder.includes(returnTo.beforeTabId)
    const at = before ? origin.tabOrder.indexOf(returnTo.beforeTabId!) : origin.tabOrder.length
    const moves = moveSteps(moving, at === 0 ? null : origin.tabOrder[at - 1])
    return runCommit(
      ctx,
      ws,
      { type: 'moveTabs', workspace: workspaceKey, toGroupId: origin.id, moves },
      noClaimChange,
      held,
      reason
    )
  }
  if (moving.length > 1) {
    return atomicSplitTabsBack({ ctx, ws, claim, holder, moving, held, reason })
  }
  return runCommit(
    ctx,
    ws,
    {
      type: 'splitGroup',
      workspace: workspaceKey,
      tabId: moving[0]!,
      besideGroupId: groupId,
      direction: 'right'
    },
    noClaimChange,
    held,
    reason
  )
}

/** Release one group claim, or every claim of a tab window (close, Move back): its tabs go to the owner. */
export async function executeGroupRelease(
  ctx: GroupTransferContext,
  params: {
    readonly windowKey: string
    readonly item?: GroupWindowClaim
    readonly reason: TransferReason
    readonly skipQuiesce?: boolean
    readonly beforeCommit?: () => boolean
  }
): Promise<boolean> {
  const { state, ports } = ctx
  const claimsOf = () =>
    claimedGroupsOf(state, params.windowKey).filter(
      (claim) => !params.item || claim.groupId === params.item.groupId
    )
  const first = claimsOf()[0]
  if (!first) {
    return false
  }
  const ws = workspaceIdentityOf(first.hostId, first.workspaceKey)
  // A move running on this workspace finishes first; then everything is read again.
  while (state.isTransferring(ws)) {
    await state.whenUnlocked(ws)
  }
  const tabsOf = (): string[] => {
    const layout = ports.layout.readWorkspace?.(ws)
    return claimsOf().flatMap(
      (claim) => layout?.groups.find((group) => group.id === claim.groupId)?.tabOrder ?? []
    )
  }
  if (claimsOf().length === 0) {
    return false
  }
  state.lockWorkspaces([ws])
  try {
    if (params.beforeCommit && !params.beforeCommit()) {
      return false
    }
    const held = params.skipQuiesce
      ? { byPty: new Map(), delivered: new Set<string>(), transfers: [], failedSources: [] }
      : await quiesceTabs(ctx, ws, tabsOf(), new Set())
    if (held.failedSources.length > 0) {
      finishHeld(ctx, held, held.transfers, false)
      reportQuiesceTabsFailure(
        ctx,
        ws,
        ownerOfWorkspace(state, ws),
        held.transfers,
        held.failedSources
      )
      return false
    }
    // Read after quiesce: tabs closed or opened in the window meanwhile go with it.
    const claims = claimsOf()
    const tabIds = tabsOf()
    const commitExtra: CommitExtra = params.beforeCommit
      ? { beforeCommit: params.beforeCommit }
      : {}
    let committed: Committed = { ok: false, code: 'commit_failed' }
    try {
      if (params.beforeCommit && !params.beforeCommit()) {
        return false
      }
      // Unknown layout (a paired host offline) or empty groups: the claims drop and nothing moves.
      committed =
        claims.length === 0
          ? { ok: true }
          : ports.layout.readWorkspace?.(ws) && tabIds.length > 0
            ? await moveBack(ctx, ws, tabIds, held, params.reason, commitExtra)
            : await runCommit(
                ctx,
                ws,
                null,
                (windows) => releaseWindowClaims(windows, params.windowKey, params.item),
                held,
                params.reason,
                commitExtra
              )
    } finally {
      finishHeld(ctx, held, held.transfers, settlementOf(committed))
    }
    return committed.ok
  } finally {
    state.unlockWorkspaces([ws])
  }
}
