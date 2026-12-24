// Tabs and groups joining a tab window (§6.3): whole groups move by claim, single tabs into its active group.

import {
  assignWindowClaim,
  type WindowClaimMutationResult
} from '../../../shared/window-ownership/window-claim-mutations'
import type { WorkspaceIdentity } from '../../../shared/window-ownership/window-claims'
import { ownerOfGroup } from '../../../shared/window-ownership/window-group-claims'
import { tabsPoppedOutWith } from '../../../shared/window-ownership/window-group-layout-moves'
import { getExecutionHostIdFromWorktreeHostIdentity } from '../../../shared/worktree/host-qualified-identity'
import {
  activeGroupOf,
  claimedGroupsOf,
  groupClaim,
  noClaimChange,
  runCommit,
  type Committed,
  type GroupTransferContext,
  type HeldInput
} from './window-group-commit'
import { planGroupMove } from './window-group-editor-folds'
import { ownershipLevelsOf } from './window-group-ownership'

/**
 * §6.3: a whole group moves into a tab window as it is (a new split there, keeping its place and its
 * `returnTo`); single tabs join the window's active group.
 */
export async function moveIntoTabWindow(
  ctx: GroupTransferContext,
  ws: WorkspaceIdentity,
  tabIds: readonly string[],
  windowKey: string,
  held: HeldInput,
  preferredGroupId?: string
): Promise<Committed> {
  const { state, ports } = ctx
  const layout = ports.layout.readWorkspace?.(ws)
  const target = preferredGroupId ?? (layout && activeGroupOf(state, windowKey, layout))
  const claim = claimedGroupsOf(state, windowKey)[0]
  if (
    !layout ||
    !target ||
    !claim ||
    state.closingWindows.has(windowKey) ||
    !layout.groups.some((group) => group.id === target) ||
    ownerOfGroup(ownershipLevelsOf(state), ws, target) !== windowKey
  ) {
    return { ok: false, code: 'commit_failed' }
  }
  const candidateWhole = layout.groups.filter(
    (group) =>
      group.tabOrder.length > 0 &&
      group.tabOrder.every((id) => tabIds.includes(id)) &&
      ownerOfGroup(ownershipLevelsOf(state), ws, group.id) !== windowKey
  )
  const initialSingles = tabIds.filter(
    (id) => !candidateWhole.some((group) => group.tabOrder.includes(id))
  )
  // If a whole group shares a writable editor resource with any single tab, move them together in one atomic moveTabs.
  const hostId = getExecutionHostIdFromWorktreeHostIdentity(ws)
  const singleRelated = new Set(
    initialSingles.flatMap((id) => tabsPoppedOutWith(layout, id, hostId))
  )
  const whole =
    initialSingles.length > 0
      ? candidateWhole.filter((group) => !group.tabOrder.some((id) => singleRelated.has(id)))
      : candidateWhole
  const singles = tabIds.filter((id) => !whole.some((group) => group.tabOrder.includes(id)))
  const command = singles.length ? planGroupMove(layout, target, singles) : null
  if (singles.length && !command) {
    return { ok: false, code: 'commit_failed' }
  }
  const claims = whole.map((group) => {
    const holder = state.appliedGroups.get(ws)?.get(group.id)
    const existing = holder
      ? claimedGroupsOf(state, holder).find((entry) => entry.groupId === group.id)
      : undefined
    return existing ?? groupClaim(claim.hostId, claim.workspaceKey, group.id)
  })
  return runCommit(
    ctx,
    ws,
    command,
    (current) =>
      claims.reduce(
        (result, next) =>
          mergeMutations(result, assignWindowClaim(result.windows, windowKey, next)),
        noClaimChange(current)
      ),
    held,
    'claim',
    {
      liveTarget: windowKey,
      beforeCommit: () =>
        !state.closingWindows.has(windowKey) &&
        ownerOfGroup(ownershipLevelsOf(state), ws, target) === windowKey
    }
  )
}

function mergeMutations(
  a: WindowClaimMutationResult,
  b: WindowClaimMutationResult
): WindowClaimMutationResult {
  return {
    windows: b.windows,
    windowsToClose: [...new Set([...a.windowsToClose, ...b.windowsToClose])],
    affectedWindowKeys: [...new Set([...a.affectedWindowKeys, ...b.affectedWindowKeys])]
  }
}
