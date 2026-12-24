// Reconcile uncertain remote ownership commands (lost reply, transport error, or waitForSeq timeout)
// against the same host's trusted authoritative layout cache before deciding to commit or mark unconfirmed.

import type { WorkspaceLayout } from '../../../shared/workspace-layout/workspace-layout-model'
import type { LayoutCommandResult } from '../../../shared/workspace-layout/workspace-layout-command-types'
import type { GroupLayoutCommand } from '../window-ownership/window-group-commit'
import type { RemoteServerLayoutTransport } from './remote-server-layout-types'
import type { RemoteServerUpstreamSession } from './remote-server-upstream-session'
import { hasRemoteClientCapability, statusIdentityOf } from './remote-server-layout-ownership-port'

const RECONCILE_SEQ_WAIT_MS = 1_500

export type PreApplyRemoteBaseline = {
  readonly statusIdentity: string
  readonly streamGeneration: number
  readonly epoch: string | undefined
  readonly seq: number | undefined
  readonly groupIds: ReadonlySet<string>
  readonly tabGroupByTabId: ReadonlyMap<string, string>
  readonly hadTabIds: ReadonlySet<string>
}

export function capturePreApplyRemoteBaseline(
  session: RemoteServerUpstreamSession,
  workspaceKey: string
): PreApplyRemoteBaseline {
  const layout = session.cache.desktopLayout(workspaceKey)?.layout
  const groupIds = new Set<string>()
  const tabGroupByTabId = new Map<string, string>()
  const hadTabIds = new Set<string>()
  if (layout) {
    for (const group of layout.groups) {
      groupIds.add(group.id)
      for (const tabId of group.tabOrder) {
        tabGroupByTabId.set(tabId, group.id)
      }
    }
    for (const tab of layout.tabs) {
      hadTabIds.add(tab.id)
    }
  }
  return {
    statusIdentity: session.statusIdentity,
    streamGeneration: session.streamGeneration,
    epoch: session.cache.epoch,
    seq: session.cache.seq,
    groupIds,
    tabGroupByTabId,
    hadTabIds
  }
}

function groupOfTab(layout: WorkspaceLayout, tabId: string): string | undefined {
  return layout.groups.find((group) => group.tabOrder.includes(tabId))?.id
}

/** Verify whether `layout` authoritatively shows the exact post-condition of `command` relative to `baseline`. */
export function verifyRemoteCommandEffect(
  command: GroupLayoutCommand,
  baseline: PreApplyRemoteBaseline,
  layout: WorkspaceLayout | undefined,
  seqAdvanced: boolean
): LayoutCommandResult | null {
  if (!layout) {
    return null
  }
  if (command.type === 'moveTabs') {
    const folds = command.editorFolds ?? []
    if (
      (command.editorFolds !== undefined && folds.length === 0) ||
      (command.moves.length === 0 && folds.length === 0) ||
      (command.split && (folds.length === 0 || command.moves.length === 0))
    ) {
      return null
    }
    const targetGroup = layout.groups.find((group) => group.id === command.toGroupId)
    if (!targetGroup || (command.split && baseline.groupIds.has(command.toGroupId))) {
      return null
    }
    const targetOrder = new Set(targetGroup.tabOrder)
    const presentTabs = new Set(layout.tabs.map((tab) => tab.id))
    const allInTarget = command.moves.every(
      (move) => targetOrder.has(move.tabId) && presentTabs.has(move.tabId)
    )
    if (!allInTarget) {
      return null
    }
    if (folds.length === 0) {
      const movedAny = command.moves.some(
        (move) => baseline.tabGroupByTabId.get(move.tabId) !== command.toGroupId
      )
      return movedAny || seqAdvanced ? {} : null
    }
    const movingIds = new Set(command.moves.map((move) => move.tabId))
    const closingIds = new Set(folds.map((fold) => fold.tabId))
    if (closingIds.size !== folds.length || [...movingIds].some((id) => closingIds.has(id))) {
      return null
    }
    const presentInAnyGroup = new Set(layout.groups.flatMap((group) => group.tabOrder))
    const allFolded = folds.every(
      (fold) =>
        fold.fromGroupId !== command.toGroupId &&
        fold.fromGroupId !== fold.survivorGroupId &&
        !closingIds.has(fold.survivorTabId) &&
        (fold.survivorGroupId === command.toGroupId || movingIds.has(fold.survivorTabId)) &&
        baseline.hadTabIds.has(fold.tabId) &&
        baseline.tabGroupByTabId.get(fold.tabId) === fold.fromGroupId &&
        baseline.hadTabIds.has(fold.survivorTabId) &&
        baseline.tabGroupByTabId.get(fold.survivorTabId) === fold.survivorGroupId &&
        !presentTabs.has(fold.tabId) &&
        !presentInAnyGroup.has(fold.tabId) &&
        presentTabs.has(fold.survivorTabId) &&
        targetOrder.has(fold.survivorTabId)
    )
    return allFolded ? { closed: [...closingIds] } : null
  }
  if (command.type === 'moveTab') {
    const nowIn = groupOfTab(layout, command.tabId)
    const moved = baseline.tabGroupByTabId.get(command.tabId) !== command.toGroupId
    return nowIn === command.toGroupId && (moved || seqAdvanced) ? {} : null
  }
  if (command.type === 'splitGroup') {
    const prevGroup = baseline.tabGroupByTabId.get(command.tabId)
    const nowGroup = groupOfTab(layout, command.tabId)
    if (!nowGroup) {
      return null
    }
    if (!baseline.groupIds.has(nowGroup) && nowGroup !== prevGroup) {
      return { groupId: nowGroup }
    }
    return null
  }
  if (command.type === 'createEmptyGroup') {
    return !baseline.groupIds.has(command.groupId) &&
      layout.groups.some((group) => group.id === command.groupId)
      ? { groupId: command.groupId }
      : null
  }
  if (command.type === 'closeEmptyGroup') {
    return baseline.groupIds.has(command.groupId) &&
      !layout.groups.some((group) => group.id === command.groupId)
      ? {}
      : null
  }
  if (command.type === 'closeTabs') {
    if (command.tabIds.length === 0) {
      return null
    }
    const present = new Set(layout.tabs.map((tab) => tab.id))
    const allGone = command.tabIds.every((id) => !present.has(id))
    const hadAny = command.tabIds.some((id) => baseline.hadTabIds.has(id))
    return allGone && (hadAny || seqAdvanced) ? { closed: [...command.tabIds] } : null
  }
  if (command.type === 'openEditorTab') {
    if (!command.tabId) {
      return null
    }
    const tab = layout.tabs.find(
      (entry) =>
        entry.id === command.tabId &&
        entry.kind === command.contentType &&
        (!command.fileId || entry.entityId === command.fileId)
    )
    const groupId = tab ? groupOfTab(layout, tab.id) : undefined
    if (!tab || !groupId || (command.groupId && groupId !== command.groupId)) {
      return null
    }
    return !baseline.hadTabIds.has(tab.id) || seqAdvanced ? { tabId: tab.id, groupId } : null
  }
  if (command.type === 'promotePreviewTab') {
    const tab = layout.tabs.find((entry) => entry.id === command.tabId)
    return tab && !tab.isPreview && seqAdvanced ? {} : null
  }
  return null
}

function isTrustedLiveHost(
  session: RemoteServerUpstreamSession,
  transport: RemoteServerLayoutTransport,
  baseline: PreApplyRemoteBaseline
): boolean {
  const snapshot = transport.getStatus(session.environmentId)
  if (
    !snapshot ||
    !hasRemoteClientCapability(snapshot) ||
    statusIdentityOf(snapshot) !== baseline.statusIdentity ||
    session.statusIdentity !== baseline.statusIdentity ||
    session.cache.status !== 'live' ||
    !session.cache.hadLiveSnapshot
  ) {
    return false
  }
  return baseline.epoch === undefined || session.cache.epoch === baseline.epoch
}

export type ReconciledRemoteApply =
  | {
      readonly outcome: 'committed'
      readonly result: LayoutCommandResult
      readonly layout: WorkspaceLayout
    }
  | { readonly outcome: 'unconfirmed' }

/** Check already-arrived authoritative frames (or await one bounded frame on the same trusted host) to settle an uncertain apply. */
export async function reconcileUncertainRemoteApply(
  session: RemoteServerUpstreamSession,
  transport: RemoteServerLayoutTransport,
  workspaceKey: string,
  command: GroupLayoutCommand,
  baseline: PreApplyRemoteBaseline,
  replyFrameSeq?: number
): Promise<ReconciledRemoteApply> {
  const checkNow = (): ReconciledRemoteApply | null => {
    if (!isTrustedLiveHost(session, transport, baseline)) {
      return null
    }
    const layout = session.cache.desktopLayout(workspaceKey)?.layout
    const seqAdvanced =
      baseline.seq !== undefined &&
      session.cache.seq !== undefined &&
      session.cache.seq > baseline.seq
    const result = verifyRemoteCommandEffect(command, baseline, layout, seqAdvanced)
    return result && layout ? { outcome: 'committed', result, layout } : null
  }
  const immediate = checkNow()
  if (immediate) {
    return immediate
  }
  const snapshot = transport.getStatus(session.environmentId)
  if (
    !snapshot ||
    snapshot.transport === 'disconnected' ||
    statusIdentityOf(snapshot) !== baseline.statusIdentity
  ) {
    return { outcome: 'unconfirmed' }
  }
  const targetSeq = replyFrameSeq ?? (baseline.seq !== undefined ? baseline.seq + 1 : undefined)
  if (targetSeq !== undefined && session.cache.status === 'live') {
    await session.waitForSeq(targetSeq, RECONCILE_SEQ_WAIT_MS)
    const afterWait = checkNow()
    if (afterWait) {
      return afterWait
    }
  }
  return { outcome: 'unconfirmed' }
}
