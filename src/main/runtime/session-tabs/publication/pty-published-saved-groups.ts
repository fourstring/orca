// Translate saved workspace tabGroups into published mobile row order IDs (preserving chat/reopened IDs, pins, and selection).

import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import { paneSessionPartition } from '../../../../shared/workspace-session/teammate-homes-session-partition'
import type { WorkspaceSessionState } from '../../../../shared/workspace-session/workspace-session-state-types'
import type { RuntimeMobileSessionTabGroup } from '../../../../shared/remote-runtime/session-graph/runtime-session-contracts'
import type { TabGroupLayoutNode } from '../../../../shared/workspace-layout/tab-groups/tab-types'
import { loadWorkspaceLayoutWithoutReport } from '../../../../shared/workspace-layout/persistence/workspace-layout-load'
import { nameBasedLoadContext } from '../../../../shared/workspace-layout/persistence/workspace-layout-minted-ids'
import { agentSessionRowId } from '../../../../shared/agent-session/view/structured-agent-session-host-tab-id'
import { collectTabGroupLayoutGroupIds } from '../../../../shared/workspace-layout/tab-groups/tab-group-moves'
import { pruneGroupLayout } from '../../../../shared/workspace-session/workspace-session-terminal-tab-close'
import { placeInMainGroups } from '../layout/main-session-tab-group-placement'

export type PublishedSavedGroups = {
  readonly groups: RuntimeMobileSessionTabGroup[]
  readonly groupLayout: TabGroupLayoutNode | undefined
}

function pickWorktree<T>(
  record: Record<string, T> | undefined,
  worktreeId: string
): Record<string, T> | undefined {
  return record && Object.hasOwn(record, worktreeId)
    ? { [worktreeId]: record[worktreeId]! }
    : undefined
}

/** Map saved tabGroups of `worktreeId` through the canonical `publishedTabOrderId` rule without importing saved selection. */
export function projectPublishedSavedGroups(
  worktreeId: string,
  connectionId: string | null | undefined,
  savedSession: WorkspaceSessionState | null | undefined
): PublishedSavedGroups | undefined {
  if (!savedSession?.tabGroups?.[worktreeId]?.length) {
    return undefined
  }
  const partition =
    paneSessionPartition(worktreeId, connectionId ?? null) ?? LOCAL_EXECUTION_HOST_ID
  const narrowed: WorkspaceSessionState = {
    ...savedSession,
    tabsByWorktree: pickWorktree(savedSession.tabsByWorktree, worktreeId) ?? {},
    ...(savedSession.unifiedTabs
      ? { unifiedTabs: pickWorktree(savedSession.unifiedTabs, worktreeId) }
      : {}),
    tabGroups: pickWorktree(savedSession.tabGroups, worktreeId),
    ...(savedSession.tabGroupLayouts
      ? { tabGroupLayouts: pickWorktree(savedSession.tabGroupLayouts, worktreeId) }
      : {}),
    ...(savedSession.openFilesByWorktree
      ? { openFilesByWorktree: pickWorktree(savedSession.openFilesByWorktree, worktreeId) }
      : {}),
    ...(savedSession.browserTabsByWorktree
      ? { browserTabsByWorktree: pickWorktree(savedSession.browserTabsByWorktree, worktreeId) }
      : {}),
    ...(savedSession.activeTabIdByWorktree
      ? { activeTabIdByWorktree: pickWorktree(savedSession.activeTabIdByWorktree, worktreeId) }
      : {}),
    ...(savedSession.activeGroupIdByWorktree
      ? { activeGroupIdByWorktree: pickWorktree(savedSession.activeGroupIdByWorktree, worktreeId) }
      : {}),
    ...(savedSession.activeTabTypeByWorktree
      ? { activeTabTypeByWorktree: pickWorktree(savedSession.activeTabTypeByWorktree, worktreeId) }
      : {})
  }
  const workspace = loadWorkspaceLayoutWithoutReport(partition, narrowed, nameBasedLoadContext())
    .layout.workspaces[worktreeId]
  if (!workspace || workspace.groups.length === 0) {
    const unifiedById = new Map(
      (savedSession.unifiedTabs?.[worktreeId] ?? []).map((tab) => [tab.id, tab])
    )
    const fallbackGroups: RuntimeMobileSessionTabGroup[] = savedSession.tabGroups[worktreeId]!.map(
      (group) => ({
        id: group.id,
        activeTabId: null,
        tabOrder: group.tabOrder.map((id) => {
          const unified = unifiedById.get(id)
          return unified?.contentType === 'agent-session'
            ? agentSessionRowId(unified.entityId, unified.id)
            : id
        })
      })
    )
    return { groups: fallbackGroups, groupLayout: savedSession.tabGroupLayouts?.[worktreeId] }
  }
  const tabById = new Map(workspace.tabs.map((tab) => [tab.id, tab]))
  const groupById = new Map(workspace.groups.map((group) => [group.id, group]))
  const order = collectTabGroupLayoutGroupIds(workspace.groupLayout)
  for (const group of workspace.groups) {
    order.add(group.id)
  }
  const groups: RuntimeMobileSessionTabGroup[] = []
  for (const groupId of order) {
    const group = groupById.get(groupId)
    if (!group) {
      continue
    }
    const seen = new Set<string>()
    const tabOrder: string[] = []
    for (const id of group.tabOrder) {
      const tab = tabById.get(id)
      const published = tab?.kind === 'agent-session' ? agentSessionRowId(tab.entityId, id) : id
      if (!seen.has(published)) {
        seen.add(published)
        tabOrder.push(published)
      }
    }
    groups.push({ id: group.id, activeTabId: null, tabOrder })
  }
  return { groups, groupLayout: workspace.groupLayout }
}

/** Merge published saved groups with existing mobile groups while preserving live active selections and mobile-only rows. */
export function mergeBaseMobileGroupsWithPublishedSaved(
  existingGroups: readonly RuntimeMobileSessionTabGroup[] | undefined,
  publishedSavedGroups: readonly RuntimeMobileSessionTabGroup[] | undefined
): RuntimeMobileSessionTabGroup[] {
  if (!publishedSavedGroups?.length) {
    return existingGroups ? [...existingGroups] : []
  }
  if (!existingGroups?.length) {
    return publishedSavedGroups.map((group) => ({
      ...group,
      activeTabId: null,
      tabOrder: [...group.tabOrder]
    }))
  }
  const publishedIds = new Set(publishedSavedGroups.flatMap((group) => group.tabOrder))
  const existingOnly = new Set(
    existingGroups.flatMap((group) => group.tabOrder).filter((id) => !publishedIds.has(id))
  )
  const placement = placeInMainGroups(publishedSavedGroups, existingGroups, existingOnly)
  const existingById = new Map(existingGroups.map((group) => [group.id, group]))
  const combined = placement.groups.map((group) => ({
    ...group,
    activeTabId: existingById.get(group.id)?.activeTabId ?? null
  }))
  for (const extra of existingGroups) {
    if (!publishedSavedGroups.some((saved) => saved.id === extra.id)) {
      combined.push({
        ...extra,
        tabOrder: extra.tabOrder.filter((id) => existingOnly.has(id))
      })
    }
  }
  return combined
}

/** Align a newly admitted tab with its committed published saved group order without changing active selection. */
export function alignAdmittedTabInMobileGroups(
  groups: RuntimeMobileSessionTabGroup[],
  publishedSavedGroups: readonly RuntimeMobileSessionTabGroup[] | undefined,
  tabId: string
): RuntimeMobileSessionTabGroup[] {
  const savedGroup = publishedSavedGroups?.find((group) => group.tabOrder.includes(tabId))
  if (!savedGroup) {
    return groups
  }
  const targetGroup = groups.find((group) => group.id === savedGroup.id)
  if (!targetGroup) {
    return groups
  }
  const savedIndex = savedGroup.tabOrder.indexOf(tabId)
  const withoutTab = targetGroup.tabOrder.filter((id) => id !== tabId)
  let insertAt = 0
  for (let i = savedIndex - 1; i >= 0; i--) {
    const prevIdx = withoutTab.indexOf(savedGroup.tabOrder[i]!)
    if (prevIdx !== -1) {
      insertAt = prevIdx + 1
      break
    }
  }
  withoutTab.splice(insertAt, 0, tabId)
  return groups.map((group) =>
    group.id === targetGroup.id
      ? { ...group, tabOrder: withoutTab }
      : { ...group, tabOrder: group.tabOrder.filter((id) => id !== tabId) }
  )
}

/** Keep existing group layout when it covers all published groups; otherwise prune the committed saved group layout. */
export function resolvePublishedMobileTabGroupLayout(
  existingLayout: TabGroupLayoutNode | undefined,
  savedLayout: TabGroupLayoutNode | undefined,
  groups: readonly RuntimeMobileSessionTabGroup[]
): TabGroupLayoutNode | undefined {
  if (existingLayout) {
    const existingIds = new Set(collectTabGroupLayoutGroupIds(existingLayout))
    if (groups.every((group) => existingIds.has(group.id))) {
      return existingLayout
    }
  }
  if (savedLayout && groups.length > 0) {
    return pruneGroupLayout(savedLayout, new Set(groups.map((group) => group.id)))
  }
  return existingLayout
}
