import {
  MAIN_WINDOW_KEY,
  workspaceIdentityOf
} from '../../../../../shared/window-ownership/window-claims'
import { ownerOfTabInSnapshot } from '../../../../../shared/window-ownership/window-ownership-snapshot-reader'
import type { WindowReplyRefusal } from '../../../../../shared/window-ownership/window-request'
import { isTerminalLeafId } from '../../../../../shared/workspace-layout/stable-pane-id'
import type { TerminalLeafId } from '../../../../../shared/workspace-layout/stable-pane-id'
import type { Tab } from '../../../../../shared/workspace-layout/tab-groups/tab-types'
import type { TerminalTab } from '../../../../../shared/workspace-layout/terminal-tab-types'
import { collectLayoutLeafIdsInOrder } from '../../../../../shared/workspace-layout/terminal-topology/terminal-pane-tree'
import {
  currentWindowKey,
  getWindowOwnershipSnapshot,
  ownerWindowKeyOfAgentSession
} from '@/lib/workspace/ownership/window-ownership-client'
import type { AppState } from '@/store/types'
import type { NoteOwnerDisplay } from '../note-source/note-source-display'

export type OwnedWindowTabsSnapshot = {
  readonly ownedGroupIds: ReadonlySet<string>
  readonly ownedUnifiedTabs: readonly Tab[]
  readonly ownedTerminalTabs: readonly TerminalTab[]
  readonly tabGroupById: ReadonlyMap<string, string>
  readonly ambiguousTabIds: ReadonlySet<string>
  readonly hasAmbiguousGroups: boolean
}

export type TerminalLeafBinding = {
  readonly unifiedTab: Tab
  readonly terminalTab: TerminalTab
  readonly leafId: TerminalLeafId
  readonly paneIndex: number
  readonly desktopPtyId: string
}

function isTabOwnedInSnapshot(
  snapshot: ReturnType<typeof getWindowOwnershipSnapshot>,
  identity: ReturnType<typeof workspaceIdentityOf>,
  display: Pick<NoteOwnerDisplay, 'hostId' | 'workspaceKey'>,
  tab: Tab,
  thisWindowKey: string
): boolean {
  if (tab.contentType === 'agent-session') {
    const owner = ownerWindowKeyOfAgentSession(
      display.workspaceKey,
      tab.entityId,
      display.hostId,
      snapshot
    )
    return owner === thisWindowKey
  }
  return ownerOfTabInSnapshot(snapshot, identity, tab.id) === thisWindowKey
}

export function selectOwnedWindowTabs(
  state: AppState,
  display: Pick<NoteOwnerDisplay, 'hostId' | 'workspaceKey'>
): OwnedWindowTabsSnapshot {
  const snapshot = getWindowOwnershipSnapshot()
  const thisWindowKey = currentWindowKey()
  const identity = workspaceIdentityOf(display.hostId, display.workspaceKey)
  const workspaceOwner = snapshot.ownerByWorkspace[identity] ?? MAIN_WINDOW_KEY
  const claimedGroupOwnerById = new Map<string, string>()
  for (const entry of snapshot.claims) {
    if (!entry.windowKey || entry.windowKey === MAIN_WINDOW_KEY) {
      continue
    }
    for (const claim of entry.claims) {
      if (
        claim.kind === 'group' &&
        claim.hostId === display.hostId &&
        claim.workspaceKey === display.workspaceKey &&
        !claimedGroupOwnerById.has(claim.groupId)
      ) {
        claimedGroupOwnerById.set(claim.groupId, entry.windowKey)
      }
    }
  }
  const hasExplicitGroupClaimHere = [...claimedGroupOwnerById.values()].includes(thisWindowKey)
  const groups = state.groupsByWorktree?.[display.workspaceKey] ?? []
  const seenGroupIds = new Set<string>()
  let hasAmbiguousGroups = false
  const ownedGroupIds = new Set<string>()
  const tabGroupById = new Map<string, string>()
  const ambiguousTabIds = new Set<string>()
  for (const group of groups) {
    if (!group.id || seenGroupIds.has(group.id)) {
      hasAmbiguousGroups = true
      continue
    }
    seenGroupIds.add(group.id)
    const claimedOwner = claimedGroupOwnerById.get(group.id)
    const groupOwnedHere =
      claimedOwner !== undefined ? claimedOwner === thisWindowKey : workspaceOwner === thisWindowKey
    for (const tabId of group.tabOrder) {
      if (tabGroupById.has(tabId)) {
        ambiguousTabIds.add(tabId)
        tabGroupById.delete(tabId)
      } else if (!ambiguousTabIds.has(tabId)) {
        tabGroupById.set(tabId, group.id)
      }
    }
    if (groupOwnedHere) {
      ownedGroupIds.add(group.id)
    }
  }
  const rawUnified = state.unifiedTabsByWorktree?.[display.workspaceKey] ?? []
  const unifiedCount = new Map<string, number>()
  for (const tab of rawUnified) {
    unifiedCount.set(tab.id, (unifiedCount.get(tab.id) ?? 0) + 1)
  }
  const ownedUnifiedTabs: Tab[] = []
  const ownedTabIds = new Set<string>()
  for (const tab of rawUnified) {
    if ((unifiedCount.get(tab.id) ?? 0) !== 1 || ambiguousTabIds.has(tab.id)) {
      ambiguousTabIds.add(tab.id)
      continue
    }
    if (tab.executionHostId && tab.executionHostId !== display.hostId) {
      continue
    }
    const orderedGroupId = tabGroupById.get(tab.id)
    if (!orderedGroupId || orderedGroupId !== tab.groupId) {
      continue
    }
    if (!isTabOwnedInSnapshot(snapshot, identity, display, tab, thisWindowKey)) {
      continue
    }
    const unclaimed = !claimedGroupOwnerById.has(tab.groupId) && !hasExplicitGroupClaimHere
    if (!ownedGroupIds.has(tab.groupId) && !unclaimed) {
      continue
    }
    ownedGroupIds.add(tab.groupId)
    ownedUnifiedTabs.push(tab)
    ownedTabIds.add(tab.id)
  }
  const ownedTerminalTabs = (state.tabsByWorktree?.[display.workspaceKey] ?? []).filter(
    (tab) => ownedTabIds.has(tab.id) && !ambiguousTabIds.has(tab.id)
  )
  return {
    ownedGroupIds,
    ownedUnifiedTabs,
    ownedTerminalTabs,
    tabGroupById,
    ambiguousTabIds,
    hasAmbiguousGroups
  }
}

export function countWorkspacePtyBindings(
  state: AppState,
  workspaceKey: string
): Map<string, number> {
  const counts = new Map<string, number>()
  for (const tab of state.tabsByWorktree?.[workspaceKey] ?? []) {
    const ptyIdsByLeafId = state.terminalLayoutsByTabId?.[tab.id]?.ptyIdsByLeafId
    if (!ptyIdsByLeafId) {
      continue
    }
    for (const ptyId of Object.values(ptyIdsByLeafId)) {
      if (ptyId) {
        counts.set(ptyId, (counts.get(ptyId) ?? 0) + 1)
      }
    }
  }
  return counts
}

export function findWorkspaceTerminalLeafBinding(
  state: AppState,
  ownedTabs: OwnedWindowTabsSnapshot,
  ptyCounts: ReadonlyMap<string, number>,
  tabId: string,
  leafId: string
):
  | { readonly ok: true; readonly binding: TerminalLeafBinding }
  | { readonly ok: false; readonly refusal: WindowReplyRefusal['reason'] } {
  if (ownedTabs.hasAmbiguousGroups) {
    return { ok: false, refusal: 'ambiguous_group' }
  }
  if (ownedTabs.ambiguousTabIds.has(tabId)) {
    return { ok: false, refusal: 'ambiguous_tab' }
  }
  const unifiedTab = ownedTabs.ownedUnifiedTabs.find(
    (tab) => tab.id === tabId && tab.contentType === 'terminal'
  )
  const terminalTab = ownedTabs.ownedTerminalTabs.find((tab) => tab.id === tabId)
  if (!unifiedTab || !terminalTab) {
    return { ok: false, refusal: 'missing_tab' }
  }
  if (!isTerminalLeafId(leafId)) {
    return { ok: false, refusal: 'binding_changed' }
  }
  const layout = state.terminalLayoutsByTabId?.[tabId]
  if (!layout?.root) {
    return { ok: false, refusal: 'binding_changed' }
  }
  const leafPosition = collectLayoutLeafIdsInOrder(layout.root).indexOf(leafId)
  if (leafPosition === -1) {
    return { ok: false, refusal: 'binding_changed' }
  }
  const desktopPtyId = layout.ptyIdsByLeafId?.[leafId] ?? null
  if (!desktopPtyId || !state.ptyIdsByTabId?.[tabId]?.includes(desktopPtyId)) {
    return { ok: false, refusal: 'binding_changed' }
  }
  if ((ptyCounts.get(desktopPtyId) ?? 0) !== 1) {
    return { ok: false, refusal: 'ambiguous_tab' }
  }
  return {
    ok: true,
    binding: { unifiedTab, terminalTab, leafId, paneIndex: leafPosition + 1, desktopPtyId }
  }
}
