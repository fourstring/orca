import { randomUUID } from 'node:crypto'
import { releaseWindowClaims } from '../../../shared/window-ownership/window-claim-mutations'
import type {
  GroupWindowClaim,
  WorkspaceIdentity
} from '../../../shared/window-ownership/window-claims'
import { joinAnchorGroupClaim } from '../../../shared/window-ownership/window-group-claims'
import type { TransferReason } from '../../../shared/window-ownership/window-ownership-contracts'
import {
  moveSteps,
  noClaimChange,
  runCommit,
  type Committed,
  type GroupTransferContext,
  type HeldInput
} from './window-group-commit'
import { planGroupMove } from './window-group-editor-folds'
import {
  cleanupEmptyGroupBestEffort,
  emptyHeldInput,
  mergeAndFoldTabsIntoGroup,
  pickSplittableTab,
  releaseWholeGroupsAtomically,
  settlementOf
} from './window-group-atomic-merge'

export { cleanupEmptyGroupBestEffort, emptyHeldInput, releaseWholeGroupsAtomically, settlementOf }

async function createAndMoveToEmptyGroup(params: {
  readonly ctx: GroupTransferContext
  readonly ws: WorkspaceIdentity
  readonly workspaceKey: string
  readonly besideGroupId: string
  readonly tabIds: readonly string[]
  readonly held: HeldInput
  readonly reason: TransferReason
}): Promise<Committed> {
  const { ctx, ws, workspaceKey, besideGroupId, tabIds, held, reason } = params
  const newGroupId = randomUUID()
  const created = await runCommit(
    ctx,
    ws,
    {
      type: 'createEmptyGroup',
      workspace: workspaceKey,
      groupId: newGroupId,
      split: { besideGroupId, direction: 'right' }
    },
    noClaimChange,
    emptyHeldInput(),
    reason
  )
  if (!created.ok) {
    return created
  }
  const moved = await runCommit(
    ctx,
    ws,
    {
      type: 'moveTabs',
      workspace: workspaceKey,
      toGroupId: newGroupId,
      moves: moveSteps(tabIds)
    },
    noClaimChange,
    held,
    reason
  )
  if (!moved.ok && !moved.unconfirmed) {
    await cleanupEmptyGroupBestEffort(ctx, ws, workspaceKey, newGroupId)
  }
  return moved
}

export async function atomicMoveBackAcrossGroups(params: {
  readonly ctx: GroupTransferContext
  readonly ws: WorkspaceIdentity
  readonly workspaceKey: string
  readonly besideGroupId: string
  readonly tabIds: readonly string[]
  readonly held: HeldInput
  readonly reason: TransferReason
  readonly holder?: string
  readonly firstClaim?: GroupWindowClaim
  readonly wholeClaim?: GroupWindowClaim
}): Promise<Committed> {
  const {
    ctx,
    ws,
    workspaceKey,
    besideGroupId,
    tabIds,
    held,
    reason,
    holder,
    firstClaim,
    wholeClaim
  } = params
  const initial = ctx.ports.layout.readWorkspace?.(ws)
  const plan = initial && planGroupMove(initial, randomUUID(), tabIds, besideGroupId)
  if (!plan) {
    return { ok: false, code: 'commit_failed' }
  }
  if (plan.editorFolds) {
    return runCommit(ctx, ws, plan, noClaimChange, held, reason)
  }
  if (ctx.ports.layout.supportsEmptyGroups?.(ws)) {
    return createAndMoveToEmptyGroup(params)
  }
  if (!holder || !firstClaim) {
    return { ok: false, code: 'commit_failed' }
  }
  if (wholeClaim) {
    return mergeAndFoldTabsIntoGroup({
      ctx,
      ws,
      workspaceKey,
      targetGroupId: wholeClaim.groupId,
      tabIds,
      reason,
      held,
      mutate: (windows) => releaseWindowClaims(windows, holder, wholeClaim)
    })
  }
  const { tabId: splitTab, besideGroupId: splitBeside } = pickSplittableTab(
    ctx.ports.layout.readWorkspace?.(ws),
    tabIds,
    besideGroupId
  )
  let newGroupId: string | undefined
  const split = await runCommit(
    ctx,
    ws,
    {
      type: 'splitGroup',
      workspace: workspaceKey,
      tabId: splitTab,
      besideGroupId: splitBeside,
      direction: 'right'
    },
    (windows, result) => {
      newGroupId = result?.groupId
      return newGroupId
        ? joinAnchorGroupClaim(windows, firstClaim, newGroupId)
        : noClaimChange(windows)
    },
    emptyHeldInput(),
    reason
  )
  if (!split.ok || !newGroupId) {
    return split.ok ? { ok: false, code: 'commit_failed' } : split
  }
  const merged = await mergeAndFoldTabsIntoGroup({
    ctx,
    ws,
    workspaceKey,
    targetGroupId: newGroupId,
    tabIds,
    reason
  })
  if (!merged.ok) {
    return merged
  }
  const releaseClaim: GroupWindowClaim = {
    kind: 'group',
    hostId: firstClaim.hostId,
    workspaceKey: firstClaim.workspaceKey,
    groupId: newGroupId
  }
  return runCommit(
    ctx,
    ws,
    null,
    (windows) => releaseWindowClaims(windows, holder, releaseClaim),
    held,
    reason
  )
}

/** Split multiple tabs back to workspace owner atomically without leaving sibling writable views across two windows. */
export async function atomicSplitTabsBack(params: {
  readonly ctx: GroupTransferContext
  readonly ws: WorkspaceIdentity
  readonly claim: GroupWindowClaim
  readonly holder: string
  readonly moving: readonly string[]
  readonly held: HeldInput
  readonly reason: TransferReason
}): Promise<Committed> {
  const { ctx, ws, claim, holder, moving, held, reason } = params
  const { workspaceKey, groupId } = claim
  if (ctx.ports.layout.supportsEmptyGroups?.(ws)) {
    return createAndMoveToEmptyGroup({
      ctx,
      ws,
      workspaceKey,
      besideGroupId: groupId,
      tabIds: moving,
      held,
      reason
    })
  }
  // Fallback without empty-group support: keep intermediate split under source tab window, then atomically release claim + drafts.
  let newGroupId: string | undefined
  const split = await runCommit(
    ctx,
    ws,
    {
      type: 'splitGroup',
      workspace: workspaceKey,
      tabId: moving[0]!,
      besideGroupId: groupId,
      direction: 'right'
    },
    (windows, result) => {
      newGroupId = result?.groupId
      return newGroupId ? joinAnchorGroupClaim(windows, claim, newGroupId) : noClaimChange(windows)
    },
    emptyHeldInput(),
    reason
  )
  if (!split.ok || !newGroupId) {
    return split.ok ? { ok: false, code: 'commit_failed' } : split
  }
  const joined = await runCommit(
    ctx,
    ws,
    {
      type: 'moveTabs',
      workspace: workspaceKey,
      toGroupId: newGroupId,
      moves: moveSteps(moving.slice(1), moving[0])
    },
    noClaimChange,
    emptyHeldInput(),
    reason
  )
  if (!joined.ok) {
    return joined
  }
  const releaseClaim: GroupWindowClaim = {
    kind: 'group',
    hostId: claim.hostId,
    workspaceKey: claim.workspaceKey,
    groupId: newGroupId
  }
  return runCommit(
    ctx,
    ws,
    null,
    (windows) => releaseWindowClaims(windows, holder, releaseClaim),
    held,
    reason
  )
}
