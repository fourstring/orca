// Atomic multi-view group splits and returns (Item 9): avoid intermediate cross-window dual writers.

import { randomUUID } from 'node:crypto'
import type { ExecutionHostId } from '../../../shared/execution-host/execution-host'
import type { WindowClaimMutationResult } from '../../../shared/window-ownership/window-claim-mutations'
import type {
  GroupWindowClaim,
  WindowClaims,
  WindowOwnershipView,
  WorkspaceIdentity
} from '../../../shared/window-ownership/window-claims'
import {
  joinAnchorGroupClaim,
  ownerOfGroup
} from '../../../shared/window-ownership/window-group-claims'
import type { LayoutGroup } from '../../../shared/workspace-layout/workspace-layout-model'
import {
  claimedGroupsOf,
  noClaimChange,
  ownerOfWorkspace,
  runCommit,
  type Committed,
  type GroupTransferContext,
  type HeldInput
} from './window-group-commit'
import { planGroupMove } from './window-group-editor-folds'
import { ownershipLevelsOf } from './window-group-ownership'
import {
  atomicMoveBackAcrossGroups,
  atomicSplitTabsBack,
  cleanupEmptyGroupBestEffort,
  releaseWholeGroupsAtomically,
  settlementOf
} from './window-group-atomic-release'
import {
  assignWholeGroupsAtomically,
  emptyHeldInput,
  mergeAndFoldTabsIntoGroup,
  pickSplittableTab
} from './window-group-atomic-merge'

export {
  atomicMoveBackAcrossGroups,
  atomicSplitTabsBack,
  emptyHeldInput,
  mergeAndFoldTabsIntoGroup,
  releaseWholeGroupsAtomically,
  settlementOf
}

/** Pop out a complete `source` group alongside related tabs from other groups in one atomic ownership cut. */
export async function atomicPopOutWithWholeSource(params: {
  readonly ctx: GroupTransferContext
  readonly ws: WorkspaceIdentity
  readonly hostId: ExecutionHostId
  readonly workspaceKey: string
  readonly source: LayoutGroup
  readonly touchedGroups: readonly LayoutGroup[]
  readonly tabIds: readonly string[]
  readonly windowKey: string
  readonly assign: (
    groupId: string,
    returnTo?: GroupWindowClaim['returnTo']
  ) => (current: readonly WindowClaims[]) => WindowClaimMutationResult
  readonly targetView: (groupId: string) => {
    readonly windowKey: string
    readonly view: WindowOwnershipView
  }
  readonly held: HeldInput
}): Promise<Committed> {
  const {
    ctx,
    ws,
    hostId,
    workspaceKey,
    source,
    touchedGroups,
    tabIds,
    windowKey,
    assign,
    targetView,
    held
  } = params
  if (
    touchedGroups.length > 1 &&
    touchedGroups.every((g) => g.tabOrder.every((id) => tabIds.includes(id)))
  ) {
    return runCommit(
      ctx,
      ws,
      null,
      (current) =>
        assignWholeGroupsAtomically(current, windowKey, hostId, workspaceKey, touchedGroups),
      held,
      'claim',
      { targetView: () => targetView(source.id), liveTarget: windowKey }
    )
  }
  const levels = ownershipLevelsOf(ctx.state)
  const sourceOwner = ownerOfGroup(levels, ws, source.id)
  const sameOwner = touchedGroups.every((g) => ownerOfGroup(levels, ws, g.id) === sourceOwner)
  if (!sameOwner) {
    return atomicPopOutTabs({
      ctx,
      ws,
      workspaceKey,
      source,
      tabIds,
      windowKey,
      returnTo: undefined,
      assign,
      targetView,
      held
    })
  }
  return mergeAndFoldTabsIntoGroup({
    ctx,
    ws,
    workspaceKey,
    targetGroupId: source.id,
    tabIds,
    reason: 'claim',
    liveTarget: windowKey,
    held,
    mutate: assign(source.id),
    targetView: () => targetView(source.id)
  })
}

/** Move multiple tabs into a new group for `windowKey` without ever splitting writable views across two windows. */
export async function atomicPopOutTabs(params: {
  readonly ctx: GroupTransferContext
  readonly ws: WorkspaceIdentity
  readonly workspaceKey: string
  readonly source: LayoutGroup
  readonly tabIds: readonly string[]
  readonly windowKey: string
  readonly returnTo: GroupWindowClaim['returnTo']
  readonly assign: (
    groupId: string,
    returnTo?: GroupWindowClaim['returnTo']
  ) => (current: readonly WindowClaims[]) => WindowClaimMutationResult
  readonly targetView: (groupId: string) => {
    readonly windowKey: string
    readonly view: WindowOwnershipView
  }
  readonly held: HeldInput
}): Promise<Committed> {
  const { ctx, ws, workspaceKey, source, tabIds, windowKey, returnTo, assign, targetView, held } =
    params
  const { state, ports } = ctx
  const initial = ports.layout.readWorkspace?.(ws)
  const destination = randomUUID()
  const plan = initial && planGroupMove(initial, destination, tabIds, source.id)
  if (!plan) {
    return { ok: false, code: 'commit_failed' }
  }
  if (plan.editorFolds) {
    return runCommit(ctx, ws, plan, assign(destination, returnTo), held, 'claim', {
      liveTarget: windowKey,
      targetView: () => targetView(destination)
    })
  }
  const sourceOwner = ownerOfGroup(ownershipLevelsOf(state), ws, source.id)
  const wsOwner = ownerOfWorkspace(state, ws)
  const sourceClaim =
    sourceOwner !== wsOwner
      ? claimedGroupsOf(state, sourceOwner).find((entry) => entry.groupId === source.id)
      : undefined

  if (ports.layout.supportsEmptyGroups?.(ws)) {
    const newGroupId = destination
    const created = await runCommit(
      ctx,
      ws,
      {
        type: 'createEmptyGroup',
        workspace: workspaceKey,
        groupId: newGroupId,
        split: { besideGroupId: source.id, direction: 'right' }
      },
      noClaimChange,
      emptyHeldInput(),
      'claim',
      { liveTarget: windowKey }
    )
    if (!created.ok) {
      return created
    }
    const moved = await runCommit(ctx, ws, plan, assign(newGroupId, returnTo), held, 'claim', {
      targetView: () => targetView(newGroupId),
      liveTarget: windowKey
    })
    if (!moved.ok && !moved.unconfirmed) {
      await cleanupEmptyGroupBestEffort(ctx, ws, workspaceKey, newGroupId)
    }
    return moved
  }

  // Fallback without empty-group support: keep intermediate split/moves under sourceOwner, then atomically assign claim + drafts.
  let newGroupId: string | undefined
  const { tabId: splitTab, besideGroupId: splitBeside } = pickSplittableTab(
    ports.layout.readWorkspace?.(ws),
    tabIds,
    source.id
  )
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
    (current, result) => {
      newGroupId = result?.groupId
      return newGroupId && sourceClaim
        ? joinAnchorGroupClaim(current, sourceClaim, newGroupId)
        : noClaimChange(current)
    },
    emptyHeldInput(),
    'claim',
    { liveTarget: windowKey }
  )
  if (!split.ok || !newGroupId) {
    return split.ok ? { ok: false, code: 'commit_failed' } : split
  }
  const targetGroupId = newGroupId
  return mergeAndFoldTabsIntoGroup({
    ctx,
    ws,
    workspaceKey,
    targetGroupId,
    tabIds,
    reason: 'claim',
    liveTarget: windowKey,
    held,
    mutate: assign(targetGroupId, returnTo),
    targetView: () => targetView(targetGroupId)
  })
}
