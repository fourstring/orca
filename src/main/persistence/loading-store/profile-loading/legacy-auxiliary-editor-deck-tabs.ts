// Unified tab synthesis and owner-identity matching for one-shot 0.6.0 auxiliary editor deck import.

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

const normalizeKeyPart = (value: string | null | undefined): string => value?.trim() || ''

export type OpenFileOwnerIdentity = Pick<
  PersistedOpenFile,
  'filePath' | 'runtimeEnvironmentId' | 'externalSshTargetId' | 'mirroredFromRuntimeSession'
>

/** Full open-file identity including runtime environment, external SSH target, and mirror flag. */
export function openFileOwnerKey(file: OpenFileOwnerIdentity): string {
  const runtime = normalizeKeyPart(file.runtimeEnvironmentId)
  const externalSsh = normalizeKeyPart(file.externalSshTargetId)
  const mirrored = file.mirroredFromRuntimeSession === true ? '1' : '0'
  return `${runtime}\0${externalSsh}\0${mirrored}\0${file.filePath}`
}

/** Renderer hydration key (runtime + path only), used to detect cross-SSH same-bucket collisions. */
export function openFileRendererCollisionKey(
  file: Pick<PersistedOpenFile, 'filePath' | 'runtimeEnvironmentId'>
): string {
  return `${normalizeKeyPart(file.runtimeEnvironmentId)}\0${file.filePath}`
}

function readOpenFileIdentityFromRecord(
  entry: Record<string, unknown>
): OpenFileOwnerIdentity | null {
  if (typeof entry.filePath !== 'string') {
    return null
  }
  return {
    filePath: entry.filePath,
    runtimeEnvironmentId:
      typeof entry.runtimeEnvironmentId === 'string' || entry.runtimeEnvironmentId === null
        ? entry.runtimeEnvironmentId
        : undefined,
    externalSshTargetId:
      typeof entry.externalSshTargetId === 'string' ? entry.externalSshTargetId : undefined,
    mirroredFromRuntimeSession: entry.mirroredFromRuntimeSession === true ? true : undefined
  }
}

export type MatchedDeckTab = {
  tab: Tab
  placementWorkspaceKey: string
}

export function findMatchingDeckTab(
  tabsByWorkspace: ReadonlyMap<string, Tab[]>,
  rawWorkspaceKey: string,
  file: PersistedOpenFile
): MatchedDeckTab | undefined {
  const ownedId = ownedEditorFileId(file.filePath, file.worktreeId, file.runtimeEnvironmentId)
  const rawOwnedId =
    rawWorkspaceKey && rawWorkspaceKey !== file.worktreeId
      ? ownedEditorFileId(file.filePath, rawWorkspaceKey, file.runtimeEnvironmentId)
      : ownedId
  const primaryKeys = [...new Set([rawWorkspaceKey, file.worktreeId].filter(Boolean))]
  for (const key of primaryKeys) {
    const candidates = tabsByWorkspace.get(key)
    if (!candidates) {
      continue
    }
    const found = candidates.find(
      (tab) =>
        tab.entityId === ownedId || tab.entityId === rawOwnedId || tab.entityId === file.filePath
    )
    if (found) {
      return { tab: found, placementWorkspaceKey: key }
    }
  }
  // Cross-workspace placement (e.g. file owned by child worktree, tab placed in parent folder workspace).
  const otherKeys = [...tabsByWorkspace.keys()].filter((key) => !primaryKeys.includes(key)).sort()
  for (const key of otherKeys) {
    const candidates = tabsByWorkspace.get(key)
    const foundOwned = candidates?.find(
      (tab) => tab.entityId === ownedId || tab.entityId === rawOwnedId
    )
    if (foundOwned) {
      return { tab: foundOwned, placementWorkspaceKey: key }
    }
  }
  const pathMatches: MatchedDeckTab[] = []
  for (const key of otherKeys) {
    const candidates = tabsByWorkspace.get(key)
    const foundByPath = candidates?.find((tab) => tab.entityId === file.filePath)
    if (foundByPath) {
      pathMatches.push({ tab: foundByPath, placementWorkspaceKey: key })
    }
  }
  return pathMatches.length === 1 ? pathMatches[0] : undefined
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
  file: OpenFileOwnerIdentity
): number {
  const targetKey = openFileOwnerKey(file)
  return bucket.findIndex((entry) => {
    if (!isRecord(entry)) {
      return false
    }
    const identity = readOpenFileIdentityFromRecord(entry)
    return identity !== null && openFileOwnerKey(identity) === targetKey
  })
}

export function findRendererCollisionOpenFileIndex(
  bucket: readonly unknown[],
  file: OpenFileOwnerIdentity
): number {
  const targetOwnerKey = openFileOwnerKey(file)
  const targetCollisionKey = openFileRendererCollisionKey(file)
  return bucket.findIndex((entry) => {
    if (!isRecord(entry)) {
      return false
    }
    const identity = readOpenFileIdentityFromRecord(entry)
    return (
      identity !== null &&
      openFileOwnerKey(identity) !== targetOwnerKey &&
      openFileRendererCollisionKey(identity) === targetCollisionKey
    )
  })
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
  tabPlacementWorkspaceKey?: string
  file: PersistedOpenFile
  deckTab: Tab | undefined
  slotKey: string
  hostId: ExecutionHostId
}): Record<string, unknown> {
  const { session, targetWorkspaceKey, file, deckTab, slotKey, hostId } = input
  const placementKey = input.tabPlacementWorkspaceKey || targetWorkspaceKey
  if (!isRecord(session.unifiedTabs) && !isRecord(session.tabGroups)) {
    return session
  }
  const unifiedTabs: Record<string, unknown> = isRecord(session.unifiedTabs)
    ? { ...session.unifiedTabs }
    : {}
  const rawExistingTabs = unifiedTabs[placementKey]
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
    placementKey !== targetWorkspaceKey ||
    targetWorkspaceKey === FLOATING_TERMINAL_WORKTREE_ID ||
    normalizeKeyPart(file.runtimeEnvironmentId) !== '' ||
    deckTab?.entityId === ownedId ||
    filePathUsedElsewhere
      ? ownedId
      : file.filePath
  const alreadyHasTab = existingTabs.some(
    (tab) =>
      isRecord(tab) &&
      tab.contentType === 'editor' &&
      (tab.entityId === entityId ||
        (placementKey === targetWorkspaceKey && tab.entityId === file.filePath) ||
        tab.entityId === ownedId)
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
  const existingGroups = cloneGroupList(tabGroups[placementKey])
  const activeGroups: Record<string, unknown> = isRecord(session.activeGroupIdByWorktree)
    ? { ...session.activeGroupIdByWorktree }
    : {}
  const rawActiveGroupId = activeGroups[placementKey]
  const activeGroupId = typeof rawActiveGroupId === 'string' ? rawActiveGroupId : undefined
  let targetGroup = existingGroups.find((group) => group.id === activeGroupId) ?? existingGroups[0]
  let createdGroupFields: Record<string, unknown> = {}
  if (!targetGroup) {
    const groupId = `aux-import-group:${placementKey}`
    targetGroup = {
      id: groupId,
      worktreeId: placementKey,
      activeTabId: tabId,
      tabOrder: [tabId]
    }
    existingGroups.push(targetGroup)
    const layouts: Record<string, unknown> = isRecord(session.tabGroupLayouts)
      ? { ...session.tabGroupLayouts }
      : {}
    layouts[placementKey] = { type: 'leaf', groupId }
    activeGroups[placementKey] = groupId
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
    worktreeId: placementKey,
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
  unifiedTabs[placementKey] = existingTabs
  tabGroups[placementKey] = existingGroups
  return {
    ...session,
    ...createdGroupFields,
    unifiedTabs,
    tabGroups
  }
}
