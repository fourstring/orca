// The commit of a tab or group move: quiesce the moved tabs, then claims, holders and the layout write in one task.

import type { ExecutionHostId } from '../../../shared/execution-host/execution-host'
import type { WindowClaimMutationResult } from '../../../shared/window-ownership/window-claim-mutations'
import {
  MAIN_WINDOW_KEY,
  type GroupWindowClaim,
  type WindowClaims,
  type WindowOwnershipView,
  type WorkspaceIdentity
} from '../../../shared/window-ownership/window-claims'
import type { TransferReason } from '../../../shared/window-ownership/window-ownership-contracts'
import type { LayoutClientVisibility } from '../../../shared/workspace-layout/client-views/workspace-layout-client-visibility'
import type {
  LayoutApplyReply,
  LayoutCommandResult
} from '../../../shared/workspace-layout/workspace-layout-command-types'
import type { WorkspaceLayout } from '../../../shared/workspace-layout/workspace-layout-model'
import type { EditorTabFold } from '../../../shared/workspace-layout/workspace-layout-move-types'
import { commitOwnershipTransferSync } from './window-ownership-commit'
import { pruneMissingGroupClaims } from './window-group-ownership'
import type { WindowLayoutCommand } from '../terminal/layout/runtime-layout-apply'
import type { WindowOwnershipState } from './window-ownership-state'
import type { GroupTransferContext, HeldInput } from './window-group-quiesce'

export {
  finishHeld,
  quiesceTabs,
  reportQuiesceTabsFailure,
  type GroupTransferContext,
  type HeldInput,
  type QuiesceTabsFailure
} from './window-group-quiesce'

/** A command main applies inside a group commit; renames never move a tab. */
export type GroupLayoutCommand = Exclude<WindowLayoutCommand, { type: 'renameTabs' }>

const unconfirmedApplyReplies = new WeakMap<object, (() => void) | undefined>()

/** Mark a failed LayoutApplyReply as unconfirmed without adding enumerable properties to the wire shape. */
export function tagUnconfirmedApplyReply<T extends LayoutApplyReply>(
  reply: T,
  afterRetention?: () => void
): T {
  unconfirmedApplyReplies.set(reply, afterRetention)
  return reply
}

export function isUnconfirmedApplyReply(reply: LayoutApplyReply | undefined): boolean {
  return Boolean(
    reply &&
    (unconfirmedApplyReplies.has(reply) || ('unconfirmed' in reply && reply.unconfirmed === true))
  )
}

export type Committed =
  | { ok: true }
  | { ok: false; code: 'commit_failed' | 'target_failed'; readonly unconfirmed?: true }

export type CommitExtra = {
  /** The sender's share when a client's command runs as a transfer (S6/S7). */
  readonly visibility?: LayoutClientVisibility
  /** Read inside the commit, after `mutate` ran. */
  readonly targetView?: () =>
    | { readonly windowKey: string; readonly view: WindowOwnershipView }
    | undefined
  /** A window the commit gives tabs to: dead before or inside the write, nothing is written. */
  readonly liveTarget?: string
  /** Optional revalidation run right before committing (e.g. crash recovery aborts if renderer recovered). */
  readonly beforeCommit?: () => boolean
}

export function noClaimChange(windows: readonly WindowClaims[]): WindowClaimMutationResult {
  return { windows, windowsToClose: [], affectedWindowKeys: [] }
}

export function ownerOfWorkspace(state: WindowOwnershipState, ws: WorkspaceIdentity): string {
  return state.applied.get(ws) ?? MAIN_WINDOW_KEY
}

export function claimedGroupsOf(
  state: WindowOwnershipState,
  windowKey: string
): GroupWindowClaim[] {
  return (state.claimsByWindow.get(windowKey) ?? []).filter(
    (claim): claim is GroupWindowClaim => claim.kind === 'group'
  )
}

/** The group a move into a tab window lands in: its active group, else its first held group. */
export function activeGroupOf(
  state: WindowOwnershipState,
  windowKey: string,
  layout: WorkspaceLayout
) {
  const held = new Set(claimedGroupsOf(state, windowKey).map((claim) => claim.groupId))
  const active = state.viewsByWindow.get(windowKey)?.split?.activeGroupId
  if (active && held.has(active) && layout.groups.some((group) => group.id === active)) {
    return active
  }
  return layout.groups.find((group) => held.has(group.id))?.id
}

/**
 * The commit run inside a layout write (or alone when nothing in the layout moves): re-applies `mutate`
 * to the live claims, prunes claims on groups the write removed (S5), and re-resolves this workspace's
 * holders against the written layout. Never throws: a throw inside a layout write freezes saving.
 */
function commitGroups(
  ctx: GroupTransferContext,
  ws: WorkspaceIdentity,
  written: WorkspaceLayout | undefined,
  mutate: (current: readonly WindowClaims[]) => WindowClaimMutationResult,
  held: HeldInput,
  reason: TransferReason,
  extra: CommitExtra & { insideLayoutWrite: boolean; editorFolds?: readonly EditorTabFold[] }
): Committed {
  const { state, ports } = ctx
  const previousRead = state.readWorkspace
  const layouts = new Map<WorkspaceIdentity, WorkspaceLayout>()
  if (written) {
    layouts.set(ws, written)
    // The stream's cache still holds the pre-write layout until the write ends.
    state.readWorkspace = (key) => (key === ws ? written : previousRead(key))
  }
  try {
    if (extra.beforeCommit && !extra.beforeCommit()) {
      return { ok: false, code: 'commit_failed' }
    }
    const result = commitOwnershipTransferSync({
      state,
      ports,
      mutate: (current) => {
        const mutated = mutate(current)
        const pruned = pruneMissingGroupClaims(mutated.windows, layouts)
        return {
          windows: pruned.windows,
          windowsToClose: [...new Set([...mutated.windowsToClose, ...pruned.windowsToClose])],
          affectedWindowKeys: [
            ...new Set([...mutated.affectedWindowKeys, ...pruned.affectedWindowKeys])
          ]
        }
      },
      heldInputByPty: held.byPty,
      deliveredHeldPtys: held.delivered,
      draftTransferIds: held.transfers?.map((transfer) => transfer.transferId),
      draftFolds: extra.editorFolds && { workspace: ws, folds: extra.editorFolds },
      reason,
      insideLayoutWrite: extra.insideLayoutWrite,
      forceHolderSync: [ws],
      ...(extra.liveTarget ? { requiredLiveTargetWindowKey: extra.liveTarget } : {}),
      ...(extra.targetView ? { resolveTargetView: extra.targetView } : {})
    })
    if (result.ok) {
      return { ok: true }
    }
    return { ok: false, code: result.code === 'target_failed' ? 'target_failed' : 'commit_failed' }
  } catch (error) {
    console.warn('[window-ownership] group commit failed:', error)
    return { ok: false, code: 'commit_failed' }
  } finally {
    state.readWorkspace = previousRead
  }
}

/** Apply `command` with the ownership commit inside its write; no command commits claims alone. */
export async function runCommit(
  ctx: GroupTransferContext,
  ws: WorkspaceIdentity,
  command: GroupLayoutCommand | null,
  mutate: (
    current: readonly WindowClaims[],
    result: LayoutCommandResult | null
  ) => WindowClaimMutationResult,
  held: HeldInput,
  reason: TransferReason,
  extra: CommitExtra = {}
): Promise<Committed & { result?: LayoutCommandResult; reply?: LayoutApplyReply }> {
  if (!command) {
    return commitGroups(ctx, ws, undefined, (current) => mutate(current, null), held, reason, {
      ...extra,
      insideLayoutWrite: false
    })
  }
  const apply = ctx.ports.layout.applyInCommit
  if (!apply) {
    return { ok: false, code: 'commit_failed' }
  }
  // Re-validated after every wait: a target that died during quiesce gets nothing written.
  if (extra.liveTarget && !ctx.ports.windows.isLive(extra.liveTarget)) {
    return { ok: false, code: 'target_failed' }
  }
  let committed: Committed | undefined
  const reply = await apply(
    ws,
    command,
    // A local write can be vetoed. A paired server may already have committed.
    (result, written) => {
      if (command.type === 'moveTabs' && command.editorFolds) {
        const target = written?.groups.find((group) => group.id === command.toGroupId)
        if (
          !target ||
          command.moves.some((move) => !target.tabOrder.includes(move.tabId)) ||
          command.editorFolds.some(
            (fold) =>
              !target.tabOrder.includes(fold.survivorTabId) ||
              written?.tabs.some((tab) => tab.id === fold.tabId)
          )
        ) {
          return false
        }
      }
      committed = commitGroups(
        ctx,
        ws,
        written,
        (current) => mutate(current, result),
        held,
        reason,
        {
          ...extra,
          editorFolds: command.type === 'moveTabs' ? command.editorFolds : undefined,
          insideLayoutWrite: true
        }
      )
      return committed.ok
    },
    extra.visibility
  )
  if (!reply.ok) {
    const reconcile = unconfirmedApplyReplies.get(reply)
    if (reconcile && command.type === 'moveTabs') {
      const publishIfLive = () => {
        const owner =
          ctx.state.appliedGroups.get(ws)?.get(command.toGroupId) ?? ownerOfWorkspace(ctx.state, ws)
        // A dead group's release will re-evaluate its owner before publishing it.
        if (!ctx.state.closingWindows.has(owner) && ctx.ports.windows.isLive(owner)) {
          reconcile()
        }
      }
      if (held.transfers?.length) {
        held.afterRetention = publishIfLive
      } else {
        publishIfLive()
      }
    }
    return {
      ok: false,
      code: committed?.ok === false ? committed.code : 'commit_failed',
      ...(isUnconfirmedApplyReply(reply) ? { unconfirmed: true as const } : {}),
      reply
    }
  }
  const result = reply.result
  if (!committed && command.type === 'moveTabs' && command.editorFolds) {
    return { ok: false, code: 'commit_failed', unconfirmed: true, reply }
  }
  // A write that changed nothing publishes no frame, so the commit runs (and publishes) on its own.
  committed ??= commitGroups(
    ctx,
    ws,
    undefined,
    (current) => mutate(current, result),
    held,
    reason,
    {
      ...extra,
      insideLayoutWrite: false
    }
  )
  return { ...committed, reply, result }
}

export function groupClaim(
  hostId: ExecutionHostId,
  workspaceKey: string,
  groupId: string,
  returnTo?: GroupWindowClaim['returnTo']
): GroupWindowClaim {
  return {
    kind: 'group',
    hostId,
    workspaceKey,
    groupId,
    ...(returnTo ? { returnTo } : {})
  }
}

/** Steps that keep `tabIds` in order, the first after `afterTabId` (null: first; absent: at the end). */
export function moveSteps(tabIds: readonly string[], afterTabId?: string | null) {
  return tabIds.map((tabId, index) => {
    const after = index === 0 ? afterTabId : tabIds[index - 1]
    return after === undefined
      ? { tabId, index: Number.MAX_SAFE_INTEGER }
      : { tabId, index: Number.MAX_SAFE_INTEGER, afterTabId: after }
  })
}
