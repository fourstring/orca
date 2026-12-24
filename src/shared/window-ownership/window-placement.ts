import { parseRoutableExecutionHostId } from '../execution-host/execution-host'
import {
  layoutGroupsVisibility,
  visibleLayoutGroups
} from '../workspace-layout/client-views/workspace-layout-client-visibility'
import { groupOfTab } from '../workspace-layout/client-views/workspace-layout-cross-owner-moves'
import { isTerminalLeafId } from '../workspace-layout/stable-pane-id'
import { collectLayoutLeafIdsInOrder } from '../workspace-layout/terminal-topology/terminal-pane-tree'
import type {
  LayoutGroup,
  LayoutTab,
  WorkspaceLayout
} from '../workspace-layout/workspace-layout-model'
import { getExecutionHostIdFromWorktreeHostIdentity } from '../worktree/host-qualified-identity'
import { workspaceIdentityOf, type WorkspaceIdentity } from './window-claims'
import { ownerOfGroup, workspaceShareOf, type OwnershipLevels } from './window-group-claims'

type DisplayLayout = {
  readonly display: WorkspaceIdentity
  readonly layout: WorkspaceLayout | undefined
}

type DesktopLayout = DisplayLayout & {
  readonly owners: OwnershipLevels
  readonly isLive: (windowKey: string) => boolean
}

type WindowTarget = { readonly display: WorkspaceIdentity; readonly windowKey: string }

type AgentBinding =
  | { readonly kind: 'agent-session'; readonly entityId: string }
  | { readonly kind: 'terminal'; readonly leafId: string; readonly ptyId: string }

type BoundView = {
  readonly tabId: string
  readonly entityId: string
} & (AgentBinding | { readonly kind: Exclude<LayoutTab['kind'], AgentBinding['kind']> })

type LayoutFailure = 'display_mismatch' | 'layout_unavailable' | 'ambiguous_group'
type TabFailure =
  | LayoutFailure
  | 'missing_tab'
  | 'ambiguous_tab'
  | 'missing_group'
  | 'binding_changed'
type WindowFailure = 'window_unavailable' | 'no_share'
type Failure<Reason extends string> = { ok: false; reason: Reason }

function placementLayout(
  display: WorkspaceIdentity,
  current: DisplayLayout
): { ok: true; layout: WorkspaceLayout; groupIds: string[] } | Failure<LayoutFailure> {
  const host = parseRoutableExecutionHostId(getExecutionHostIdFromWorktreeHostIdentity(display))
  if (!host || display !== current.display) {
    return { ok: false, reason: 'display_mismatch' }
  }
  const { layout } = current
  if (!layout) {
    return { ok: false, reason: 'layout_unavailable' }
  }
  if (!layout.worktreeId || workspaceIdentityOf(host.id, layout.worktreeId) !== display) {
    return { ok: false, reason: 'display_mismatch' }
  }
  const groupIds = layout.groups.map((group) => group.id)
  if (groupIds.includes('') || new Set(groupIds).size !== groupIds.length) {
    return { ok: false, reason: 'ambiguous_group' }
  }
  return { ok: true, layout, groupIds }
}

type ShareResult =
  | { ok: true; groups: readonly LayoutGroup[] }
  | Failure<LayoutFailure | WindowFailure | 'missing_group'>

export function resolveWindowShare(target: WindowTarget, current: DesktopLayout): ShareResult {
  const { display, windowKey } = target
  const read = placementLayout(display, current)
  if (!read.ok) {
    return read
  }
  if (!windowKey || !current.isLive(windowKey)) {
    return { ok: false, reason: 'window_unavailable' }
  }
  const share = workspaceShareOf(current.owners, windowKey, display, read.groupIds)
  if (share.kind === 'none') {
    return { ok: false, reason: 'no_share' }
  }
  if (!read.groupIds.length && read.layout.tabs.length) {
    return { ok: false, reason: 'missing_group' }
  }
  if (!read.groupIds.length || (share.kind === 'groups' && !share.groupIds.size)) {
    return { ok: true, groups: [] }
  }
  const visibility =
    share.kind === 'groups'
      ? layoutGroupsVisibility(read.layout, share.groupIds)
      : { tab: () => true }
  const groups = visibleLayoutGroups(read.layout, visibility)
  return groups.length ? { ok: true, groups } : { ok: false, reason: 'missing_group' }
}

export function resolveExplicitWindow(
  target: WindowTarget,
  current: DesktopLayout,
  selection: (WindowTarget & { readonly activeGroupId: string | null }) | undefined
):
  | { ok: true; windowKey: string; groupId: string }
  | Failure<LayoutFailure | WindowFailure | 'owner_empty' | 'missing_group'> {
  const share = resolveWindowShare(target, current)
  if (!share.ok) {
    return share
  }
  const { display, windowKey } = target
  const active =
    selection?.display === display && selection.windowKey === windowKey
      ? selection.activeGroupId
      : null
  const group = share.groups.find((entry) => entry.id === active) ?? share.groups[0]
  return group ? { ok: true, windowKey, groupId: group.id } : { ok: false, reason: 'owner_empty' }
}

function boundTabGroup(
  layout: WorkspaceLayout,
  binding: AgentBinding | BoundView
): { ok: true; groupId: string; tab: LayoutTab } | Failure<TabFailure> {
  let matches: LayoutTab[]
  if (binding.kind === 'terminal') {
    const { leafId, ptyId } = binding
    const leaves = layout.leaves
    if (!isTerminalLeafId(leafId) || !ptyId || !leaves || leaves[leafId]?.ptyId !== ptyId) {
      return { ok: false, reason: 'binding_changed' }
    }
    if (Object.values(leaves).filter((leaf) => leaf.ptyId === ptyId).length !== 1) {
      return { ok: false, reason: 'ambiguous_tab' }
    }
    matches = []
    for (const tab of layout.tabs) {
      if (tab.kind !== 'terminal') {
        continue
      }
      for (const id of collectLayoutLeafIdsInOrder(tab.panes.root)) {
        if (id === leafId) {
          matches.push(tab)
        }
      }
    }
  } else if (binding.kind === 'agent-session') {
    matches = layout.tabs.filter(
      (tab) => tab.kind === 'agent-session' && tab.entityId === binding.entityId
    )
  } else {
    matches = layout.tabs.filter((tab) => tab.id === binding.tabId && tab.kind === binding.kind)
  }
  const tab = matches[0]
  if (!tab?.id || !tab.entityId) {
    return { ok: false, reason: 'missing_tab' }
  }
  if (matches.length !== 1 || layout.tabs.filter((other) => other.id === tab.id).length !== 1) {
    return { ok: false, reason: 'ambiguous_tab' }
  }
  const groupId = groupOfTab(layout, tab.id)
  if (!groupId) {
    return { ok: false, reason: 'missing_group' }
  }
  for (const group of layout.groups) {
    const index = group.tabOrder.indexOf(tab.id)
    if (index !== -1 && (group.id !== groupId || group.tabOrder.includes(tab.id, index + 1))) {
      return { ok: false, reason: 'ambiguous_group' }
    }
  }
  return { ok: true, groupId, tab }
}

export function resolveTargetOwner(
  target: (AgentBinding | BoundView) & { readonly display: WorkspaceIdentity },
  current: DesktopLayout
):
  | { ok: true; windowKey: string; groupId: string; tabId: string }
  | Failure<TabFailure | WindowFailure> {
  const { display } = target
  const read = placementLayout(display, current)
  if (!read.ok) {
    return read
  }
  const position = boundTabGroup(read.layout, target)
  if (!position.ok) {
    return position
  }
  const { groupId, tab } = position
  if ('tabId' in target && (target.tabId !== tab.id || target.entityId !== tab.entityId)) {
    return { ok: false, reason: 'binding_changed' }
  }
  const windowKey = ownerOfGroup(current.owners, display, groupId)
  if (!windowKey || !current.isLive(windowKey)) {
    return { ok: false, reason: 'window_unavailable' }
  }
  const share = workspaceShareOf(current.owners, windowKey, display, read.groupIds)
  if (share.kind === 'none' || (share.kind === 'groups' && !share.groupIds.has(groupId))) {
    return { ok: false, reason: 'no_share' }
  }
  return { ok: true, windowKey, groupId, tabId: tab.id }
}

export function resolveSourceGroup(
  verifiedParent: AgentBinding & { readonly display: WorkspaceIdentity },
  current: DisplayLayout
): { ok: true; groupId: string; afterTabId: string } | Failure<TabFailure> {
  const read = placementLayout(verifiedParent.display, current)
  if (!read.ok) {
    return read
  }
  const position = boundTabGroup(read.layout, verifiedParent)
  return position.ok
    ? { ok: true, groupId: position.groupId, afterTabId: position.tab.id }
    : position
}
