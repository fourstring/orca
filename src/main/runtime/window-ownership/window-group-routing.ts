// Layout commands from windows and clients that touch a split workspace: S6 transfers and S7 claim joins.

import {
  joinAnchorGroupClaim,
  ownerOfGroup
} from '../../../shared/window-ownership/window-group-claims'
import {
  fileTabElsewhere,
  tabsPoppedOutWith
} from '../../../shared/window-ownership/window-group-layout-moves'
import { movesAcrossGroupOwners } from '../../../shared/workspace-layout/client-views/workspace-layout-cross-owner-moves'
import { layoutGroupsVisibility } from '../../../shared/workspace-layout/client-views/workspace-layout-client-visibility'
import { ownerOfTab, ownershipLevelsOf, shareOf } from './window-group-ownership'
import { getExecutionHostIdFromWorktreeHostIdentity } from '../../../shared/worktree/host-qualified-identity'
import type { WorkspaceIdentity } from '../../../shared/window-ownership/window-claims'
import type { LayoutClientVisibility } from '../../../shared/workspace-layout/client-views/workspace-layout-client-visibility'
import type {
  LayoutApplyReply,
  LayoutCommandResult
} from '../../../shared/workspace-layout/workspace-layout-command-types'
import {
  claimedGroupsOf,
  finishHeld,
  noClaimChange,
  ownerOfWorkspace,
  quiesceTabs,
  reportQuiesceTabsFailure,
  runCommit,
  type GroupLayoutCommand,
  type Committed,
  type GroupTransferContext
} from './window-group-commit'
import { settlementOf } from './window-group-atomic-moves'

/** The tabs a cross-owner command moves, whose panes hold input during the transfer. */
export function movedTabIdsOf(command: GroupLayoutCommand): string[] {
  if (command.type === 'moveTabs') {
    return [
      ...command.moves.map((move) => move.tabId),
      ...(command.editorFolds ?? []).map((fold) => fold.tabId)
    ]
  }
  if (command.type === 'moveTabToWorkspace') {
    return command.tabs.map((tab) => tab.tabId)
  }
  return MOVES_ONE_TAB.has(command.type) && 'tabId' in command && command.tabId
    ? [command.tabId]
    : []
}

const MOVES_ONE_TAB = new Set<GroupLayoutCommand['type']>([
  'moveTab',
  'movePane',
  'movePaneToNewTab',
  'splitGroup'
])

/** The group a command makes a new group beside (S7), if any. */
export function splitAnchorOf(command: GroupLayoutCommand): string | undefined {
  if (command.type === 'splitGroup') {
    return command.besideGroupId
  }
  if (command.type === 'createEmptyGroup') {
    return command.split.besideGroupId
  }
  return 'split' in command && command.split && 'besideGroupId' in command.split
    ? command.split.besideGroupId
    : undefined
}

/** The group a split command made: main mints a split's, a window names an open's or an empty one's. */
function newGroupIdOf(
  command: GroupLayoutCommand,
  result: LayoutCommandResult | null
): string | undefined {
  if (command.type === 'splitGroup') {
    return result?.groupId
  }
  if (command.type === 'moveTabs' && command.split) {
    return command.toGroupId
  }
  return splitAnchorOf(command) !== undefined && 'groupId' in command ? command.groupId : undefined
}

/** A busy transfer answers as a changed group set: the sender redraws from main's next frame and may retry. */
const BUSY: LayoutApplyReply = { ok: false, code: 'group_set_changed' }

export function routeSplitWorkspaceCommand(
  ctx: GroupTransferContext,
  resolve: (workspace: string) => WorkspaceIdentity | null,
  command: GroupLayoutCommand,
  visibility?: LayoutClientVisibility,
  validate?: () => boolean
): Promise<LayoutApplyReply> | null {
  const { state, ports } = ctx
  const ws = resolve(command.workspace)
  const layout = ws && state.appliedGroups.has(ws) ? state.readWorkspace(ws) : undefined
  if (!ws || !layout) {
    return null
  }
  const hostId = getExecutionHostIdFromWorktreeHostIdentity(ws)
  if (command.type === 'openEditorTab') {
    const target = command.split?.besideGroupId ?? command.groupId
    const holder =
      (target && state.appliedGroups.get(ws)?.get(target)) ?? ownerOfWorkspace(state, ws)
    const share = shareOf(state, state.readWorkspace, holder, ws)
    const shown =
      (visibility?.group && !target ? visibility.tab : undefined) ??
      (share.kind === 'all'
        ? () => true
        : layoutGroupsVisibility(layout, share.kind === 'groups' ? share.groupIds : new Set()).tab)
    const elsewhere = fileTabElsewhere(layout, command, shown, hostId)
    if (elsewhere) {
      const owner = ownerOfTab(state, state.readWorkspace, ws, elsewhere)
      if (hostId) {
        ports.windows.revealEditor?.(owner, {
          worktreeId: command.workspace,
          tabId: elsewhere,
          executionHostId: hostId
        })
      }
      ports.windows.focusWindow(owner, 'focus')
      return Promise.resolve({ ok: true, result: { tabId: elsewhere } })
    }
  }
  const levels = ownershipLevelsOf(state)
  const crosses = movesAcrossGroupOwners(
    { workspaces: { [command.workspace]: layout } },
    command,
    (key, groupId) => ownerOfGroup(levels, resolve(key) ?? ws, groupId)
  )
  if (crosses) {
    const moving = new Set(movedTabIdsOf(command))
    for (const id of moving) {
      if (tabsPoppedOutWith(layout, id, hostId).some((sibling) => !moving.has(sibling))) {
        return Promise.resolve(BUSY)
      }
    }
  }
  const anchor = splitAnchorOf(command)
  return crosses || (anchor !== undefined && state.appliedGroups.get(ws)?.has(anchor))
    ? executeSplitWorkspaceCommand(ctx, ws, command, visibility, crosses, validate)
    : null
}

/**
 * S6: a command moving tabs across owners runs as a transfer (lock, quiesce the moved tabs, holders
 * re-resolved inside its write). S7: a group it splits beside a claimed group joins that claim.
 */
export async function executeSplitWorkspaceCommand(
  ctx: GroupTransferContext,
  ws: WorkspaceIdentity,
  command: GroupLayoutCommand,
  visibility: LayoutClientVisibility | undefined,
  crossesOwners: boolean,
  validate?: () => boolean
): Promise<LayoutApplyReply> {
  const { state, ports } = ctx
  const anchorOf = () => {
    const anchorId = splitAnchorOf(command)
    const holder = anchorId ? state.appliedGroups.get(ws)?.get(anchorId) : undefined
    return holder
      ? claimedGroupsOf(state, holder).find((claim) => claim.groupId === anchorId)
      : undefined
  }
  // The window the command gives tabs to; it must outlive the quiesce.
  const destinationOf = (): string | undefined => {
    const groupId = 'toGroupId' in command ? command.toGroupId : splitAnchorOf(command)
    const holder = groupId ? state.appliedGroups.get(ws)?.get(groupId) : undefined
    return holder ?? undefined
  }
  const destination = destinationOf()
  while (state.isTransferring(ws)) {
    if (crossesOwners || !(await state.waitForLayoutWrite(ws))) {
      return BUSY
    }
    if (state.frozenForQuit || destination !== destinationOf() || validate?.() === false) {
      return BUSY
    }
  }
  const unlockWrite = state.lockLayoutWrite(ws, crossesOwners)
  try {
    const moved = crossesOwners ? movedTabIdsOf(command) : []
    const held = await quiesceTabs(ctx, ws, moved, new Set())
    if (held.failedSources.length > 0) {
      finishHeld(ctx, held, held.transfers, false)
      reportQuiesceTabsFailure(ctx, ws, destination ?? '', held.transfers, held.failedSources)
      return BUSY
    }
    let committed: Committed & { reply?: LayoutApplyReply } = { ok: false, code: 'commit_failed' }
    try {
      // Re-validated after quiesce: a destination that closed or changed hands meanwhile refuses.
      if (
        validate?.() !== false &&
        destination === destinationOf() &&
        (!destination || ports.windows.isLive(destination))
      ) {
        const anchor = anchorOf()
        committed = await runCommit(
          ctx,
          ws,
          command,
          (windows, result) => {
            const made = newGroupIdOf(command, result)
            return anchor && made && made !== anchor.groupId
              ? joinAnchorGroupClaim(windows, anchor, made)
              : noClaimChange(windows)
          },
          held,
          'claim',
          {
            ...(visibility ? { visibility } : {}),
            ...(destination ? { liveTarget: destination } : {})
          }
        )
      }
    } finally {
      finishHeld(ctx, held, held.transfers, settlementOf(committed))
    }
    if (!committed.ok) {
      // The sender redraws from main's next frame.
      return committed.reply && !committed.reply.ok ? committed.reply : BUSY
    }
    return committed.reply ?? BUSY
  } finally {
    unlockWrite()
  }
}
