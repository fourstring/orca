// Quiesce and held-input settlement for tab/group transfers (§6.1 step 2).

import { randomUUID } from 'node:crypto'
import type { WorkspaceIdentity } from '../../../shared/window-ownership/window-claims'
import {
  appendMainHeldPtyInput,
  settleHeldPtyInput,
  type MainHeldPtyInputSegment
} from '../../ipc/pty/delivery/pty-window-holder-bridge'
import { deliverHeldInputToCurrentOwners } from './window-ownership-commit'
import { ownerOfTab, ptyTabResolver } from './window-group-ownership'
import type { WindowOwnershipPorts } from './window-ownership-ports'
import type { WindowOwnershipState } from './window-ownership-state'
import { windowDocTokenFromPorts } from './window-view-state-handoff'

export type GroupTransferContext = {
  readonly state: WindowOwnershipState
  readonly ports: WindowOwnershipPorts
  readonly quiesceTimeoutMs: number
  readonly targetReadyTimeoutMs: number
}

export type HeldInput = {
  afterRetention?: () => void
  readonly byPty: Map<string, MainHeldPtyInputSegment[]>
  readonly delivered: Set<string>
  readonly transfers?: readonly { readonly windowKey: string; readonly transferId: string }[]
}

export type QuiesceTabsFailure = {
  readonly windowKey: string
  readonly reason: 'release_timeout' | 'draft_flush_incomplete'
}

/** Quiesce each live window that holds some of `tabIds` now (§6.1 step 2): only their panes hold input. */
export async function quiesceTabs(
  ctx: GroupTransferContext,
  ws: WorkspaceIdentity,
  tabIds: readonly string[],
  skipWindows: ReadonlySet<string>
): Promise<
  HeldInput & {
    readonly transfers: { windowKey: string; transferId: string }[]
    readonly failedSources: QuiesceTabsFailure[]
  }
> {
  const { state, ports } = ctx
  const read = state.readWorkspace
  const sources = new Set(tabIds.map((tabId) => ownerOfTab(state, read, ws, tabId)))
  const byPty = new Map<string, MainHeldPtyInputSegment[]>()
  const transfers: { windowKey: string; transferId: string }[] = []
  const failedSources: QuiesceTabsFailure[] = []
  const moving = new Set(tabIds)
  const preWriteLayout = read(ws)
  const tabOf = ptyTabResolver(state, preWriteLayout)
  const preWriteTabsBySource = new Map<string, Set<string>>()
  for (const tabId of tabIds) {
    const owner = ownerOfTab(state, () => preWriteLayout, ws, tabId)
    let set = preWriteTabsBySource.get(owner)
    if (!set) {
      set = new Set()
      preWriteTabsBySource.set(owner, set)
    }
    set.add(tabId)
  }
  await Promise.all(
    [...sources].map(async (windowKey) => {
      if (skipWindows.has(windowKey) || !ports.windows.isLive(windowKey)) {
        return
      }
      const transferId = randomUUID()
      transfers.push({ windowKey, transferId })
      state.draftHandoff.beginRelease(transferId, windowKey, [ws], tabIds)
      state.viewStateHandoff.beginRelease({
        transferId,
        sourceWindowKey: windowKey,
        fromDoc: windowDocTokenFromPorts(ports, windowKey),
        workspaces: [ws],
        preWriteTabIdsByWorkspace: new Map([
          [ws, preWriteTabsBySource.get(windowKey) ?? new Set(tabIds)]
        ]),
        ports
      })
      try {
        const response = await ports.windows.requestRelease(
          windowKey,
          { transferId, workspaces: [ws], tabIds },
          ctx.quiesceTimeoutMs
        )
        if (!response) {
          state.draftHandoff.abortRelease(transferId)
          state.viewStateHandoff.settleRelease(transferId)
          if (ports.windows.isLive(windowKey)) {
            failedSources.push({ windowKey, reason: 'release_timeout' })
          }
          return
        }
        for (const [ptyId, segments] of Object.entries(response.heldInput)) {
          const tabId = tabOf(ptyId)
          // A window that holds its whole workspace may answer for unmoved panes too (R5).
          if (
            segments.length > 0 &&
            state.workspaceByPty.get(ptyId) === ws &&
            tabId &&
            moving.has(tabId)
          ) {
            appendMainHeldPtyInput(byPty, ptyId, segments)
          } else {
            settleHeldPtyInput(segments, false)
          }
        }
        if (response.flushIncomplete && ports.windows.isLive(windowKey)) {
          state.draftHandoff.abortRelease(transferId)
          state.viewStateHandoff.settleRelease(transferId)
          failedSources.push({ windowKey, reason: 'draft_flush_incomplete' })
        } else if (!response.flushIncomplete) {
          state.viewStateHandoff.stageReleaseViews(
            transferId,
            windowKey,
            response.views,
            response.sourceDoc
          )
        }
      } catch {
        state.draftHandoff.abortRelease(transferId)
        state.viewStateHandoff.settleRelease(transferId)
        // A crashed or closing source skips quiesce; a live source that fails aborts.
        if (ports.windows.isLive(windowKey)) {
          failedSources.push({ windowKey, reason: 'release_timeout' })
        }
      }
    })
  )
  return { byPty, delivered: new Set(), transfers, failedSources }
}

export function reportQuiesceTabsFailure(
  ctx: GroupTransferContext,
  ws: WorkspaceIdentity,
  targetWindowKey: string,
  transfers: readonly { windowKey: string }[],
  failedSources: readonly QuiesceTabsFailure[]
): void {
  const reason = failedSources[0]?.reason ?? 'release_timeout'
  const sources = new Set([
    ...failedSources.map((failure) => failure.windowKey),
    ...transfers.map((transfer) => transfer.windowKey)
  ])
  for (const source of sources) {
    if (ctx.ports.windows.isLive(source)) {
      ctx.ports.windows.sendMoveFailed(source, {
        workspaces: [ws],
        targetWindowKey,
        reason
      })
    }
  }
}

export function finishHeld(
  ctx: GroupTransferContext,
  held: HeldInput,
  transfers: readonly { windowKey: string; transferId: string }[],
  settlement: boolean | 'committed' | 'aborted' | 'unconfirmed'
): void {
  const outcome: 'committed' | 'aborted' | 'unconfirmed' =
    settlement === true ? 'committed' : settlement === false ? 'aborted' : settlement
  deliverHeldInputToCurrentOwners(ctx.state, ctx.ports, held.byPty, held.delivered)
  for (const { windowKey, transferId } of transfers) {
    const retainedViewEnvs =
      outcome === 'unconfirmed'
        ? ctx.state.viewStateHandoff.markReleaseUnconfirmed(transferId, ctx.ports)
        : null
    if (outcome !== 'unconfirmed') {
      ctx.state.viewStateHandoff.settleRelease(transferId)
    }
    const notice =
      outcome === 'committed'
        ? ctx.state.draftHandoff.finishRelease(transferId)
        : outcome === 'unconfirmed'
          ? ctx.state.draftHandoff.markReleaseUnconfirmed(transferId, ctx.state, ctx.ports, {
              refreshLiveSnapshot: !held.afterRetention
            })
          : ctx.state.draftHandoff.abortRelease(transferId, 'aborted')
    if (!held.afterRetention && retainedViewEnvs && retainedViewEnvs.size > 0) {
      const draftEnvs = new Set(
        ctx.state.draftHandoff
          .listUncertainDrafts()
          .map((entry) => entry.environmentId)
          .filter((id): id is string => Boolean(id))
      )
      for (const envId of retainedViewEnvs) {
        if (!draftEnvs.has(envId) && ctx.state.viewStateHandoff.hasUncertainForEnv(envId)) {
          ctx.ports.layout.editorDrafts?.refreshRemoteAuthoritativeSnapshot?.(
            envId,
            'reconcile uncertain view state'
          )
        }
      }
    }
    if (ctx.ports.windows.isLive(windowKey)) {
      ctx.ports.windows.notifyReleaseSettled?.(windowKey, notice)
      if (outcome === 'aborted') {
        ctx.ports.windows.notifyReleaseAborted(windowKey, transferId)
      }
    }
  }
  if (outcome === 'unconfirmed') {
    held.afterRetention?.()
  }
}
