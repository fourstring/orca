import { assignWindowClaim } from '../../../shared/window-ownership/window-claim-mutations'
import type {
  GroupWindowClaim,
  WindowClaims,
  WorkspaceIdentity
} from '../../../shared/window-ownership/window-claims'
import {
  groupClaim,
  noClaimChange,
  runCommit,
  type Committed,
  type GroupTransferContext,
  type HeldInput
} from './window-group-commit'
import { groupOfTab } from './window-group-ownership'
import { atomicPopOutTabs, atomicPopOutWithWholeSource } from './window-group-atomic-moves'
import type { TabsMoveParams } from './window-group-transfer'

/** §6.1: a whole group is claimed as it is; a tab sharing its strip is split off beside it first. */
export async function popOut(
  ctx: GroupTransferContext,
  ws: WorkspaceIdentity,
  { hostId, workspaceKey }: Pick<TabsMoveParams, 'hostId' | 'workspaceKey'>,
  tabIds: readonly string[],
  windowKey: string,
  held: HeldInput
): Promise<Committed> {
  const layout = ctx.ports.layout.readWorkspace?.(ws)
  const first = tabIds[0]!
  const sourceId = layout ? groupOfTab(layout, first) : undefined
  const source = layout?.groups.find((group) => group.id === sourceId)
  if (!layout || !source) {
    return { ok: false, code: 'commit_failed' }
  }
  const targetView = (groupId: string) => ({
    windowKey,
    view: {
      activeWorkspace: { hostId, workspaceKey },
      activeRepoId: null,
      split: {
        activeGroupId: groupId,
        activeTabId: first,
        activeTabType: null,
        activeFileId: null,
        activeBrowserTabId: null
      }
    }
  })
  const assign =
    (groupId: string, returnTo?: GroupWindowClaim['returnTo']) =>
    (current: readonly WindowClaims[]) =>
      assignWindowClaim(current, windowKey, groupClaim(hostId, workspaceKey, groupId, returnTo))
  let groupId: string | undefined
  const sourceWhole = source.tabOrder.every((id) => tabIds.includes(id))
  const allInSource = tabIds.every((id) => source.tabOrder.includes(id))
  if (sourceWhole && allInSource) {
    return runCommit(ctx, ws, null, assign(source.id), held, 'claim', {
      targetView: () => targetView(source.id),
      liveTarget: windowKey
    })
  }
  if (sourceWhole) {
    const touchedGroups = layout.groups.filter((g) => g.tabOrder.some((id) => tabIds.includes(id)))
    return atomicPopOutWithWholeSource({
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
    })
  }
  const remaining = source.tabOrder.filter((id) => !tabIds.includes(id))
  const after = source.tabOrder.slice(source.tabOrder.indexOf(first) + 1)
  const returnTo = {
    groupId: source.id,
    beforeTabId: after.find((id) => remaining.includes(id)) ?? null
  }
  if (tabIds.length > 1) {
    return atomicPopOutTabs({
      ctx,
      ws,
      workspaceKey,
      source,
      tabIds,
      windowKey,
      returnTo,
      assign,
      targetView,
      held
    })
  }
  const split = await runCommit(
    ctx,
    ws,
    {
      type: 'splitGroup',
      workspace: workspaceKey,
      tabId: first,
      besideGroupId: source.id,
      direction: 'right'
    },
    (current, result) => {
      groupId = result?.groupId
      return groupId ? assign(groupId, returnTo)(current) : noClaimChange(current)
    },
    held,
    'claim',
    { targetView: () => (groupId ? targetView(groupId) : undefined), liveTarget: windowKey }
  )
  if (!split.ok || !groupId) {
    return split.ok ? { ok: false, code: 'commit_failed' } : split
  }
  return split
}
