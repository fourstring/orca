// Unified tab synthesis for one-shot 0.6.0 auxiliary editor deck import.

import { basename } from 'node:path'
import {
  LOCAL_EXECUTION_HOST_ID,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import { FLOATING_TERMINAL_WORKTREE_ID } from '../../../../shared/workspace/identity/floating-workspace-id'
import type { Tab, TabGroup } from '../../../../shared/workspace-layout/tab-groups/tab-types'
import { ownedEditorFileId } from '../../../../shared/workspace-session/workspace-session-pane-ownership'
import type { PersistedOpenFile } from '../../../../shared/workspace-session/workspace-session-state-types'
import { tabGroupSchema } from '../../../../shared/workspace-session/workspace-session-tab-schemas'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const normalizeRuntimeKey = (value: string | null | undefined): string => value?.trim() || ''

export function openFileOwnerKey(
  file: Pick<PersistedOpenFile, 'filePath' | 'runtimeEnvironmentId'>
): string {
  return `${normalizeRuntimeKey(file.runtimeEnvironmentId)}\0${file.filePath}`
}

export function findMatchingDeckTab(
  tabsByWorkspace: ReadonlyMap<string, Tab[]>,
  rawWorkspaceKey: string,
  file: PersistedOpenFile
): Tab | undefined {
  const candidates = tabsByWorkspace.get(rawWorkspaceKey) ?? tabsByWorkspace.get(file.worktreeId)
  if (!candidates) {
    return undefined
  }
  const ownedId = ownedEditorFileId(file.filePath, file.worktreeId, file.runtimeEnvironmentId)
  return candidates.find((tab) => tab.entityId === ownedId || tab.entityId === file.filePath)
}

export function ensureOpenFilesBucket(
  session: Record<string, unknown>,
  workspaceKey: string
): { session: Record<string, unknown>; bucket: unknown[] } {
  const existingMap: Record<string, unknown> = isRecord(session.openFilesByWorktree)
    ? { ...session.openFilesByWorktree }
    : {}
  const rawBucket = existingMap[workspaceKey]
  const existingList: unknown[] = Array.isArray(rawBucket)
    ? rawBucket.map((entry) => (isRecord(entry) ? { ...entry } : entry))
    : []
  existingMap[workspaceKey] = existingList
  return {
    session: { ...session, openFilesByWorktree: existingMap },
    bucket: existingList
  }
}

export function findExistingOpenFileIndex(
  bucket: readonly unknown[],
  file: Pick<PersistedOpenFile, 'filePath' | 'runtimeEnvironmentId'>
): number {
  const targetKey = openFileOwnerKey(file)
  return bucket.findIndex(
    (entry) =>
      isRecord(entry) &&
      typeof entry.filePath === 'string' &&
      openFileOwnerKey({
        filePath: entry.filePath,
        runtimeEnvironmentId:
          typeof entry.runtimeEnvironmentId === 'string' || entry.runtimeEnvironmentId === null
            ? entry.runtimeEnvironmentId
            : undefined
      }) === targetKey
  )
}

function cloneGroupList(raw: unknown): TabGroup[] {
  if (!Array.isArray(raw)) {
    return []
  }
  const groups: TabGroup[] = []
  for (const item of raw) {
    const parsed = tabGroupSchema.safeParse(item)
    if (parsed.success) {
      groups.push({ ...parsed.data, tabOrder: [...parsed.data.tabOrder] })
    }
  }
  return groups
}

export function appendEditorTabForImportedFile(input: {
  session: Record<string, unknown>
  targetWorkspaceKey: string
  file: PersistedOpenFile
  deckTab: Tab | undefined
  slotKey: string
  hostId: ExecutionHostId
}): Record<string, unknown> {
  const { session, targetWorkspaceKey, file, deckTab, slotKey, hostId } = input
  if (!isRecord(session.unifiedTabs) && !isRecord(session.tabGroups)) {
    return session
  }
  const unifiedTabs: Record<string, unknown> = isRecord(session.unifiedTabs)
    ? { ...session.unifiedTabs }
    : {}
  const rawExistingTabs = unifiedTabs[targetWorkspaceKey]
  const existingTabs: unknown[] = Array.isArray(rawExistingTabs) ? [...rawExistingTabs] : []
  const ownedId = ownedEditorFileId(file.filePath, targetWorkspaceKey, file.runtimeEnvironmentId)
  const openFilesMap = isRecord(session.openFilesByWorktree) ? session.openFilesByWorktree : {}
  const filePathUsedElsewhere = Object.entries(openFilesMap).some(
    ([wsKey, bucket]) =>
      wsKey !== targetWorkspaceKey &&
      Array.isArray(bucket) &&
      bucket.some((entry) => isRecord(entry) && entry.filePath === file.filePath)
  )
  const entityId =
    targetWorkspaceKey === FLOATING_TERMINAL_WORKTREE_ID ||
    normalizeRuntimeKey(file.runtimeEnvironmentId) !== '' ||
    deckTab?.entityId === ownedId ||
    filePathUsedElsewhere
      ? ownedId
      : file.filePath
  const alreadyHasTab = existingTabs.some(
    (tab) =>
      isRecord(tab) &&
      tab.contentType === 'editor' &&
      (tab.entityId === entityId || tab.entityId === file.filePath || tab.entityId === ownedId)
  )
  if (alreadyHasTab) {
    return session
  }
  const usedTabIds = new Set(
    existingTabs
      .filter((tab): tab is Record<string, unknown> => isRecord(tab))
      .map((tab) => (typeof tab.id === 'string' ? tab.id : ''))
  )
  const preferredId = deckTab?.id && !usedTabIds.has(deckTab.id) ? deckTab.id : entityId
  let tabId = usedTabIds.has(preferredId) ? `aux-import:${slotKey}:${entityId}` : preferredId
  let suffix = 1
  while (usedTabIds.has(tabId)) {
    tabId = `aux-import:${slotKey}:${entityId}:${suffix++}`
  }

  const tabGroups: Record<string, unknown> = isRecord(session.tabGroups)
    ? { ...session.tabGroups }
    : {}
  const existingGroups = cloneGroupList(tabGroups[targetWorkspaceKey])
  const activeGroups: Record<string, unknown> = isRecord(session.activeGroupIdByWorktree)
    ? { ...session.activeGroupIdByWorktree }
    : {}
  const rawActiveGroupId = activeGroups[targetWorkspaceKey]
  const activeGroupId = typeof rawActiveGroupId === 'string' ? rawActiveGroupId : undefined
  let targetGroup = existingGroups.find((group) => group.id === activeGroupId) ?? existingGroups[0]
  let createdGroupFields: Record<string, unknown> = {}
  if (!targetGroup) {
    const groupId = `aux-import-group:${targetWorkspaceKey}`
    targetGroup = {
      id: groupId,
      worktreeId: targetWorkspaceKey,
      activeTabId: tabId,
      tabOrder: [tabId]
    }
    existingGroups.push(targetGroup)
    const layouts: Record<string, unknown> = isRecord(session.tabGroupLayouts)
      ? { ...session.tabGroupLayouts }
      : {}
    layouts[targetWorkspaceKey] = { type: 'leaf', groupId }
    activeGroups[targetWorkspaceKey] = groupId
    createdGroupFields = { tabGroupLayouts: layouts, activeGroupIdByWorktree: activeGroups }
  } else {
    targetGroup.tabOrder.push(tabId)
    if (!targetGroup.activeTabId) {
      targetGroup.activeTabId = tabId
    }
  }
  const maxSortOrder = existingTabs.reduce<number>(
    (max, tab) =>
      isRecord(tab) && typeof tab.sortOrder === 'number' ? Math.max(max, tab.sortOrder) : max,
    -1
  )
  const importedTab: Tab = {
    id: tabId,
    entityId,
    groupId: targetGroup.id,
    worktreeId: targetWorkspaceKey,
    ...(hostId !== LOCAL_EXECUTION_HOST_ID ? { executionHostId: hostId } : {}),
    contentType: 'editor',
    label: deckTab?.label || basename(file.relativePath.replaceAll('\\', '/')) || file.relativePath,
    customLabel: deckTab?.customLabel ?? null,
    color: deckTab?.color ?? null,
    sortOrder: maxSortOrder + 1,
    createdAt: deckTab?.createdAt ?? 0,
    ...(file.isPreview ? { isPreview: true } : {}),
    ...(deckTab?.isPinned ? { isPinned: true } : {})
  }
  existingTabs.push(importedTab)
  unifiedTabs[targetWorkspaceKey] = existingTabs
  tabGroups[targetWorkspaceKey] = existingGroups
  return {
    ...session,
    ...createdGroupFields,
    unifiedTabs,
    tabGroups
  }
}
