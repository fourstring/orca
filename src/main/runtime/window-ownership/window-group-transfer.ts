// Tab and group moves between the windows of one workspace (§6.1, §6.3): a new tab window, an existing one, or back.

import { randomUUID } from 'node:crypto'
import type { ExecutionHostId } from '../../../shared/execution-host/execution-host'
import {
  isTabWindowClaims,
  workspaceIdentityOf,
  type WorkspaceIdentity
} from '../../../shared/window-ownership/window-claims'
import { tabsPoppedOutWith } from '../../../shared/window-ownership/window-group-layout-moves'
import type {
  ClaimOptions,
  ClaimResult,
  ClaimTarget
} from '../../../shared/window-ownership/window-ownership-contracts'
import {
  finishHeld,
  groupClaim,
  ownerOfWorkspace,
  quiesceTabs,
  reportQuiesceTabsFailure,
  type Committed,
  type GroupTransferContext
} from './window-group-commit'
import { groupOfTab, ownerOfTab } from './window-group-ownership'
import { moveIntoTabWindow } from './window-group-join'
import { popOut } from './window-group-pop-out'
import { moveBack } from './window-group-release'
import { settlementOf } from './window-group-atomic-moves'
import { waitWithAbortSignal } from './window-explicit-file-open-published'

export type TabsMoveParams = {
  readonly hostId: ExecutionHostId
  readonly workspaceKey: string
  readonly tabIds: readonly string[]
  readonly target: ClaimTarget
  readonly targetGroupId?: string
  readonly skipFocus?: boolean
  readonly budgetMs?: number
  readonly signal?: AbortSignal
  readonly opts: ClaimOptions
}

/** Move tabs of one workspace to a new tab window, an existing tab window of it, or back to its owner (§6.1–6.3). */
export async function executeTabsMove(
  ctx: GroupTransferContext,
  params: TabsMoveParams
): Promise<ClaimResult> {
  const { state, ports } = ctx
  const { hostId, workspaceKey, targetGroupId, opts } = params
  const ws = workspaceIdentityOf(hostId, workspaceKey)
  const layout = ports.layout.readWorkspace?.(ws)
  if (
    !layout ||
    params.tabIds.length === 0 ||
    params.tabIds.some((tabId) => groupOfTab(layout, tabId) === undefined)
  ) {
    // Main's copy of an outdated server's layout is at best a mirror, so a miss there is not proof of removal.
    return {
      ok: false,
      code: ports.layout.isOutdatedHost?.(hostId) ? 'host_outdated' : 'item_not_found'
    }
  }
  const owner = ownerOfWorkspace(state, ws)
  const targetKey = params.target === 'new-window' ? null : params.target.windowKey
  const targetClaims = targetKey ? state.claimsByWindow.get(targetKey) : undefined
  const intoTabWindow =
    targetKey !== null &&
    targetKey !== owner &&
    targetClaims !== undefined &&
    isTabWindowClaims(targetClaims) &&
    targetClaims[0]?.kind === 'group' &&
    workspaceIdentityOf(targetClaims[0].hostId, targetClaims[0].workspaceKey) === ws
  // S9: a tab moves only between the windows of its workspace.
  if (targetKey !== null && targetKey !== owner && !intoTabWindow) {
    return { ok: false, code: 'invalid_target' }
  }
  if (state.isTransferring(ws) || params.signal?.aborted) {
    return { ok: false, code: state.isTransferring(ws) ? 'busy' : 'commit_failed' }
  }
  // W16: archived workspaces are not claim targets; moving tabs back to their owner stays allowed.
  if (targetKey !== owner) {
    const row = ports.catalog.findWorkspaceRow(hostId, workspaceKey)
    if (row.exists && row.isArchived) {
      return { ok: false, code: 'workspace_archived' }
    }
  }
  const tabIds = [
    ...new Set(params.tabIds.flatMap((tabId) => tabsPoppedOutWith(layout, tabId, hostId)))
  ]
  // B7: a bot's locked Home tab stays in the home's window; moving back to its owner stays allowed.
  if (targetKey !== owner && ports.catalog.isBotHomeTab) {
    const tabById = new Map(layout.tabs.map((tab) => [tab.id, tab]))
    const locked = tabIds.some((id) => {
      const tab = tabById.get(id)
      return tab !== undefined && ports.catalog.isBotHomeTab!(hostId, workspaceKey, tab)
    })
    if (locked) {
      return { ok: false, code: 'invalid_target' }
    }
  }
  state.lockWorkspaces([ws])
  const windowKey = targetKey ?? randomUUID()
  let createdWindow = false
  try {
    if (targetKey === null) {
      const anchor = groupOfTab(layout, tabIds[0]!)!
      createdWindow = Boolean(
        await Promise.resolve(
          ports.windows.openWindow({
            kind: 'tab',
            windowKey,
            primaryClaim: groupClaim(hostId, workspaceKey, anchor),
            ...(opts.dropPoint ? { dropPoint: opts.dropPoint } : {}),
            ...(opts.bounds !== undefined ? { bounds: opts.bounds } : {})
          })
        )
      )
      if (!createdWindow || params.signal?.aborted) {
        return failMove(ctx, windowKey, createdWindow, 'target_failed')
      }
    }
    if (!ports.windows.isReady(windowKey)) {
      const waitMs = Math.min(
        ctx.targetReadyTimeoutMs,
        Math.max(1, params.budgetMs ?? ctx.targetReadyTimeoutMs)
      )
      const ready = await waitWithAbortSignal(
        () => ports.windows.waitUntilReady(windowKey, waitMs),
        params.signal
      )
      if (!ready) {
        return failMove(ctx, windowKey, createdWindow, 'target_failed')
      }
    }
    const read = state.readWorkspace
    // Re-validated after the wait: tabs closed meanwhile stay out of the move.
    const quiescing = present(ports, ws, tabIds).filter(
      (tabId) => ownerOfTab(state, read, ws, tabId) !== windowKey
    )
    if (quiescing.length === 0) {
      return present(ports, ws, tabIds).length > 0
        ? { ok: true, windowKey }
        : failMove(ctx, windowKey, createdWindow, 'commit_failed')
    }
    const held = await quiesceTabs(ctx, ws, quiescing, new Set([windowKey]))
    if (held.failedSources.length > 0 || params.signal?.aborted) {
      finishHeld(ctx, held, held.transfers, false)
      if (held.failedSources.length > 0) {
        reportQuiesceTabsFailure(ctx, ws, windowKey, held.transfers, held.failedSources)
      }
      return failMove(ctx, windowKey, createdWindow, 'commit_failed')
    }
    let committed: Committed | { ok: false; code: 'workspace_archived'; unconfirmed?: true }
    committed = { ok: false, code: 'commit_failed' }
    // The receiver of a move back is the workspace's owner now, which may have changed during quiesce.
    let receiver = windowKey
    try {
      // And again after quiesce: the layout and the target may have changed while sources held input.
      const moving = present(ports, ws, quiescing)
      if (moving.length > 0) {
        if (targetKey === null || intoTabWindow) {
          const row = ports.catalog.findWorkspaceRow(hostId, workspaceKey)
          if (row.exists && row.isArchived) {
            committed = { ok: false, code: 'workspace_archived' }
          } else if (targetKey === null) {
            committed = await popOut(ctx, ws, params, moving, windowKey, held)
          } else {
            committed = await moveIntoTabWindow(ctx, ws, moving, windowKey, held, targetGroupId)
          }
        } else {
          receiver = ownerOfWorkspace(state, ws)
          committed = await moveBack(ctx, ws, moving, held, 'release')
        }
      }
    } finally {
      finishHeld(ctx, held, held.transfers, settlementOf(committed))
    }
    if (!committed.ok) {
      return failMove(ctx, windowKey, createdWindow, committed.code, committed.unconfirmed === true)
    }
    if (!params.skipFocus && !state.frozenForQuit && state.claimsByWindow.has(receiver)) {
      ports.windows.focusWindow(receiver, opts.cause === 'user' ? 'focus' : 'show-inactive')
    }
    return { ok: true, windowKey: receiver }
  } finally {
    state.unlockWorkspaces([ws])
  }
}

function present(
  ports: GroupTransferContext['ports'],
  ws: WorkspaceIdentity,
  tabIds: readonly string[]
) {
  const layout = ports.layout.readWorkspace?.(ws)
  return layout ? tabIds.filter((tabId) => groupOfTab(layout, tabId) !== undefined) : []
}

/** A failed move closes the window it opened (it holds nothing). */
function failMove(
  ctx: GroupTransferContext,
  windowKey: string,
  createdWindow: boolean,
  code: 'commit_failed' | 'target_failed' | 'workspace_archived',
  unconfirmed = false
): ClaimResult & { readonly unconfirmed?: true } {
  if (!unconfirmed && createdWindow && !ctx.state.claimsByWindow.has(windowKey)) {
    ctx.ports.windows.destroyWindow(windowKey)
  }
  return { ok: false, code, ...(unconfirmed ? { unconfirmed: true as const } : {}) }
}
