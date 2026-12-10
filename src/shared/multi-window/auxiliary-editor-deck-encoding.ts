import type { PersistedOpenFile } from '../workspace-session/workspace-session-state-types'
import type {
  AuxiliaryDeckSourceOpenFile,
  AuxiliaryEditorDeckRecord,
  AuxiliaryEditorDeckSnapshot,
  PersistedTabGroup,
  PersistedTabGroupLayoutNode,
  PersistedUnifiedTab
} from './auxiliary-editor-deck-types'

function pruneDeckLayoutForGroups(
  node: PersistedTabGroupLayoutNode,
  validGroupIds: ReadonlySet<string>
): PersistedTabGroupLayoutNode | null {
  if (node.type === 'leaf') {
    return validGroupIds.has(node.groupId) ? node : null
  }
  const first = pruneDeckLayoutForGroups(node.first, validGroupIds)
  const second = pruneDeckLayoutForGroups(node.second, validGroupIds)
  if (!first || !second) {
    return first ?? second
  }
  return { ...node, first, second }
}

function toPersistedOpenFile(
  file: AuxiliaryDeckSourceOpenFile,
  editorDrafts: Readonly<Record<string, string>>
): PersistedOpenFile {
  const isReadOnly = file.readOnly === true
  const dirtyDraftContent =
    !isReadOnly && (file.isDirty ?? true) ? editorDrafts[file.id] : undefined
  return {
    filePath: file.filePath,
    relativePath: file.relativePath,
    worktreeId: file.worktreeId,
    language: file.language,
    ...(file.isPreview ? { isPreview: true } : {}),
    ...(file.runtimeEnvironmentId !== undefined
      ? { runtimeEnvironmentId: file.runtimeEnvironmentId }
      : {}),
    ...(file.mirroredFromRuntimeSession === true ? { mirroredFromRuntimeSession: true } : {}),
    ...(file.externalSshTargetId !== undefined
      ? { externalSshTargetId: file.externalSshTargetId }
      : {}),
    ...(isReadOnly
      ? { readOnly: true, ...(file.liveTail === true ? { liveTail: true } : {}) }
      : {}),
    ...(dirtyDraftContent !== undefined ? { dirtyDraftContent } : {}),
    ...(!isReadOnly && file.lastKnownDiskSignature !== undefined
      ? { lastKnownDiskSignature: file.lastKnownDiskSignature }
      : {})
  }
}

function promotedEditEntityId(
  file: AuxiliaryDeckSourceOpenFile,
  usedFilePaths: ReadonlySet<string>
): string {
  const runtimeKey = file.runtimeEnvironmentId?.trim() || null
  const needsOwnedId =
    runtimeKey !== null || file.worktreeId === '__floating__' || usedFilePaths.has(file.filePath)
  return needsOwnedId
    ? `editor:${encodeURIComponent(file.worktreeId)}:${encodeURIComponent(runtimeKey ?? 'local')}:${encodeURIComponent(file.filePath)}`
    : file.filePath
}

function buildPersistedGroups(
  tabs: readonly PersistedUnifiedTab[],
  groups: readonly PersistedTabGroup[]
): PersistedTabGroup[] {
  const validTabIds = new Set(tabs.map((tab) => tab.id))
  const tabIdsByGroup = new Map<string, string[]>()
  for (const tab of tabs) {
    ;(tabIdsByGroup.get(tab.groupId) ?? tabIdsByGroup.set(tab.groupId, []).get(tab.groupId)!).push(
      tab.id
    )
  }
  return groups.flatMap((group) => {
    const tabOrder = [
      ...new Set([
        ...group.tabOrder.filter((id) => validTabIds.has(id)),
        ...(tabIdsByGroup.get(group.id) ?? [])
      ])
    ]
    if (tabOrder.length === 0) {
      return []
    }
    const recentTabIds = group.recentTabIds?.filter((id) => validTabIds.has(id))
    const activeTabId =
      group.activeTabId && validTabIds.has(group.activeTabId)
        ? group.activeTabId
        : (recentTabIds?.at(-1) ?? tabOrder.at(-1) ?? null)
    return [
      {
        id: group.id,
        worktreeId: group.worktreeId,
        activeTabId,
        tabOrder,
        ...(recentTabIds !== undefined ? { recentTabIds } : {})
      }
    ]
  })
}

function pickAllowedIds(
  source: Readonly<Record<string, string | null>> | undefined,
  allowedByWorkspace: ReadonlyMap<string, ReadonlySet<string>>,
  rewriteId?: ReadonlyMap<string, string>
): Record<string, string | null> {
  const result: Record<string, string | null> = {}
  for (const [workspaceId, rawId] of Object.entries(source ?? {})) {
    const id = rawId ? (rewriteId?.get(rawId) ?? rawId) : rawId
    if (id && allowedByWorkspace.get(workspaceId)?.has(id)) {
      result[workspaceId] = id
    }
  }
  return result
}

/** Encode a live renderer snapshot into a durable auxiliary deck, keeping cross-workspace edit tabs and dirty unstaged diff drafts. */
export function encodeAuxiliaryEditorDeckRecord(
  snapshot: AuxiliaryEditorDeckSnapshot
): AuxiliaryEditorDeckRecord {
  const editorDrafts = snapshot.editorDrafts ?? {}
  const deckOpenFilesByWorkspace: Record<string, PersistedOpenFile[]> = {}
  const editBackingIdsByWorkspace = new Map<string, Set<string>>()
  const allEditBackingIds = new Set<string>()
  const usedFilePaths = new Set<string>()
  const persistedEditByKey = new Map<string, { workspaceId: string; index: number }>()
  const promotedDiffEntityIdByDiffId = new Map<string, string>()

  for (const file of snapshot.openFiles) {
    if (file.mode !== 'edit') {
      continue
    }
    const bucket = (deckOpenFilesByWorkspace[file.worktreeId] ??= [])
    const index = bucket.length
    bucket.push(toPersistedOpenFile(file, editorDrafts))
    usedFilePaths.add(file.filePath)
    const key = `${file.worktreeId}\0${file.runtimeEnvironmentId ?? ''}\0${file.filePath}`
    if (!persistedEditByKey.has(key)) {
      persistedEditByKey.set(key, { workspaceId: file.worktreeId, index })
    }
    const backingIds = editBackingIdsByWorkspace.get(file.worktreeId) ?? new Set<string>()
    backingIds.add(file.id)
    backingIds.add(file.filePath)
    allEditBackingIds.add(file.id)
    allEditBackingIds.add(file.filePath)
    editBackingIdsByWorkspace.set(file.worktreeId, backingIds)
  }

  // Preserve unsaved edits from editable unstaged diffs: upgrade a clean edit record or promote the diff + its tab to edit.
  for (const file of snapshot.openFiles) {
    if (
      file.mode !== 'diff' ||
      file.diffSource !== 'unstaged' ||
      file.readOnly === true ||
      editorDrafts[file.id] === undefined
    ) {
      continue
    }
    const key = `${file.worktreeId}\0${file.runtimeEnvironmentId ?? ''}\0${file.filePath}`
    const existingRef = persistedEditByKey.get(key)
    const persistedDiff = toPersistedOpenFile(file, editorDrafts)
    if (existingRef) {
      const existingEntry = deckOpenFilesByWorkspace[existingRef.workspaceId]?.[existingRef.index]
      if (
        existingEntry &&
        existingEntry.readOnly !== true &&
        existingEntry.dirtyDraftContent === undefined
      ) {
        deckOpenFilesByWorkspace[existingRef.workspaceId][existingRef.index] = {
          ...existingEntry,
          dirtyDraftContent: persistedDiff.dirtyDraftContent,
          ...(persistedDiff.lastKnownDiskSignature !== undefined
            ? { lastKnownDiskSignature: persistedDiff.lastKnownDiskSignature }
            : {})
        }
      }
      continue
    }
    const bucket = (deckOpenFilesByWorkspace[file.worktreeId] ??= [])
    persistedEditByKey.set(key, { workspaceId: file.worktreeId, index: bucket.length })
    bucket.push(persistedDiff)
    const promotedEntityId = promotedEditEntityId(file, usedFilePaths)
    usedFilePaths.add(file.filePath)
    promotedDiffEntityIdByDiffId.set(file.id, promotedEntityId)
    const backingIds = editBackingIdsByWorkspace.get(file.worktreeId) ?? new Set<string>()
    backingIds.add(promotedEntityId)
    backingIds.add(file.filePath)
    allEditBackingIds.add(promotedEntityId)
    allEditBackingIds.add(file.filePath)
    editBackingIdsByWorkspace.set(file.worktreeId, backingIds)
  }

  const deckTabsByWorkspace: Record<string, PersistedUnifiedTab[]> = {}
  const deckGroupsByWorkspace: Record<string, PersistedTabGroup[]> = {}
  const deckLayoutsByWorkspace: Record<string, PersistedTabGroupLayoutNode> = {}
  const deckActiveGroupByWorkspace: Record<string, string | null> = {}
  const keptTabIdsByWorkspace = new Map<string, Set<string>>()
  const allowedActiveFilesByWorkspace = new Map<string, Set<string>>(
    [...editBackingIdsByWorkspace].map(([ws, ids]) => [ws, new Set(ids)])
  )

  for (const [workspaceId, rawTabs] of Object.entries(snapshot.unifiedTabsByWorktree ?? {})) {
    const candidateTabs: PersistedUnifiedTab[] = []
    for (const tab of rawTabs) {
      if (tab.entityId.startsWith('html-preview::')) {
        continue
      }
      if (tab.contentType === 'editor' && allEditBackingIds.has(tab.entityId)) {
        candidateTabs.push(tab)
        continue
      }
      const promotedEntityId =
        tab.contentType === 'diff' ? promotedDiffEntityIdByDiffId.get(tab.entityId) : undefined
      if (promotedEntityId) {
        candidateTabs.push({ ...tab, contentType: 'editor', entityId: promotedEntityId })
      }
    }
    if (candidateTabs.length === 0) {
      continue
    }
    const rawGroups = snapshot.groupsByWorktree?.[workspaceId] ?? []
    if (rawGroups.length === 0) {
      deckTabsByWorkspace[workspaceId] = candidateTabs
      keptTabIdsByWorkspace.set(workspaceId, new Set(candidateTabs.map((tab) => tab.id)))
      const allowed = allowedActiveFilesByWorkspace.get(workspaceId) ?? new Set<string>()
      candidateTabs.forEach((tab) => allowed.add(tab.entityId))
      allowedActiveFilesByWorkspace.set(workspaceId, allowed)
      continue
    }
    const keptGroups = buildPersistedGroups(candidateTabs, rawGroups)
    const keptGroupIds = new Set(keptGroups.map((group) => group.id))
    const keptTabs = candidateTabs.filter((tab) => keptGroupIds.has(tab.groupId))
    if (keptGroups.length === 0 || keptTabs.length === 0) {
      continue
    }
    deckTabsByWorkspace[workspaceId] = keptTabs
    deckGroupsByWorkspace[workspaceId] = keptGroups
    const existingLayout = snapshot.layoutByWorktree?.[workspaceId]
    deckLayoutsByWorkspace[workspaceId] = (existingLayout
      ? pruneDeckLayoutForGroups(existingLayout, keptGroupIds)
      : null) ?? {
      type: 'leaf',
      groupId: keptGroups[0].id
    }
    const requestedGroup = snapshot.activeGroupIdByWorktree?.[workspaceId]
    deckActiveGroupByWorkspace[workspaceId] =
      requestedGroup && keptGroupIds.has(requestedGroup) ? requestedGroup : keptGroups[0].id
    keptTabIdsByWorkspace.set(workspaceId, new Set(keptTabs.map((tab) => tab.id)))
    const allowed = allowedActiveFilesByWorkspace.get(workspaceId) ?? new Set<string>()
    keptTabs.forEach((tab) => allowed.add(tab.entityId))
    allowedActiveFilesByWorkspace.set(workspaceId, allowed)
  }

  const deckActiveTabByWorkspace = pickAllowedIds(
    snapshot.activeTabIdByWorktree,
    keptTabIdsByWorkspace
  )
  return {
    deckOpenFilesByWorkspace,
    deckActiveFileByWorkspace: pickAllowedIds(
      snapshot.activeFileIdByWorktree,
      allowedActiveFilesByWorkspace,
      promotedDiffEntityIdByDiffId
    ),
    deckTabsByWorkspace,
    deckGroupsByWorkspace,
    deckLayoutsByWorkspace,
    deckActiveGroupByWorkspace,
    ...(Object.keys(deckActiveTabByWorkspace).length > 0 ? { deckActiveTabByWorkspace } : {})
  }
}
