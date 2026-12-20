// Rescues dirty writable open files from workspaces being purged before renderer hydration.

import { basename } from 'node:path'
import { FLOATING_TERMINAL_WORKTREE_ID } from '../../../../shared/workspace/identity/floating-workspace-id'
import type { Tab, TabGroup } from '../../../../shared/workspace-layout/tab-groups/tab-types'
import { ownedEditorFileId } from '../../../../shared/workspace-session/workspace-session-pane-ownership'
import type {
  PersistedOpenFile,
  WorkspaceSessionState
} from '../../../../shared/workspace-session/workspace-session-state-types'
import {
  executionHostOfPartition,
  type WorkspaceSessionPartitionId
} from '../../../../shared/workspace-session/teammate-homes-session-partition'
import { cachedSessionRefsForSession } from '../../../../shared/workspace-layout/persistence/workspace-layout-load-ties'
import { noteSlicedSessionPatch } from '../../../../shared/workspace-layout/persistence/workspace-layout-session-refs-cache'
import { worktreeWorkspaceKey } from '../../../../shared/workspace/identity/workspace-scope'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import type { WrittenWorkspaceScope } from './workspace-session-write-listeners'
import {
  buildAuxiliaryDraftRecoveryPair,
  enqueueLegacyAuxiliaryDraftRecoveryExports,
  type AuxiliaryDraftExportRuntime
} from '../profile-loading/legacy-auxiliary-draft-recovery-export'
import { openFileOwnerKey } from '../profile-loading/legacy-auxiliary-editor-deck-tabs'

function appendRescuedFileToFloatingSession(
  localSession: WorkspaceSessionState,
  openFile: PersistedOpenFile
): WorkspaceSessionState {
  const existingFiles = localSession.openFilesByWorktree?.[FLOATING_TERMINAL_WORKTREE_ID] ?? []
  const targetKey = openFileOwnerKey(openFile)
  const alreadyPresent = existingFiles.some((file) => openFileOwnerKey(file) === targetKey)
  const nextFloatingFiles = alreadyPresent ? existingFiles : [...existingFiles, openFile]

  const nextOpenFilesByWorktree = {
    ...localSession.openFilesByWorktree,
    [FLOATING_TERMINAL_WORKTREE_ID]: nextFloatingFiles
  }

  if (!localSession.unifiedTabs && !localSession.tabGroups) {
    return {
      ...localSession,
      openFilesByWorktree: nextOpenFilesByWorktree
    }
  }

  const existingTabs = localSession.unifiedTabs?.[FLOATING_TERMINAL_WORKTREE_ID] ?? []
  const entityId = ownedEditorFileId(
    openFile.filePath,
    FLOATING_TERMINAL_WORKTREE_ID,
    openFile.runtimeEnvironmentId
  )
  const hasTab = existingTabs.some(
    (tab) =>
      tab.contentType === 'editor' &&
      (tab.entityId === entityId || tab.entityId === openFile.filePath)
  )
  if (hasTab) {
    return {
      ...localSession,
      openFilesByWorktree: nextOpenFilesByWorktree
    }
  }

  const usedTabIds = new Set(existingTabs.map((tab) => tab.id))
  let tabId = entityId
  let suffix = 1
  while (usedTabIds.has(tabId)) {
    tabId = `purged-rescue:${entityId}:${suffix++}`
  }

  const existingGroups: TabGroup[] = (
    localSession.tabGroups?.[FLOATING_TERMINAL_WORKTREE_ID] ?? []
  ).map((group) => ({ ...group, tabOrder: [...group.tabOrder] }))
  const activeGroupId = localSession.activeGroupIdByWorktree?.[FLOATING_TERMINAL_WORKTREE_ID]
  let targetGroup = existingGroups.find((group) => group.id === activeGroupId) ?? existingGroups[0]
  let nextLayouts = localSession.tabGroupLayouts
  let nextActiveGroups = localSession.activeGroupIdByWorktree
  if (!targetGroup) {
    const groupId = `purged-rescue-group:${FLOATING_TERMINAL_WORKTREE_ID}`
    targetGroup = {
      id: groupId,
      worktreeId: FLOATING_TERMINAL_WORKTREE_ID,
      activeTabId: tabId,
      tabOrder: [tabId]
    }
    existingGroups.push(targetGroup)
    nextLayouts = {
      ...localSession.tabGroupLayouts,
      [FLOATING_TERMINAL_WORKTREE_ID]: { type: 'leaf', groupId }
    }
    nextActiveGroups = {
      ...localSession.activeGroupIdByWorktree,
      [FLOATING_TERMINAL_WORKTREE_ID]: groupId
    }
  } else {
    targetGroup.tabOrder.push(tabId)
    if (!targetGroup.activeTabId) {
      targetGroup.activeTabId = tabId
    }
  }

  const maxSortOrder = existingTabs.reduce((max, tab) => Math.max(max, tab.sortOrder), -1)
  const rescuedTab: Tab = {
    id: tabId,
    entityId,
    groupId: targetGroup.id,
    worktreeId: FLOATING_TERMINAL_WORKTREE_ID,
    contentType: 'editor',
    label: basename(openFile.relativePath.replaceAll('\\', '/')) || openFile.relativePath,
    customLabel: null,
    color: null,
    sortOrder: maxSortOrder + 1,
    createdAt: 0
  }

  return {
    ...localSession,
    openFilesByWorktree: nextOpenFilesByWorktree,
    unifiedTabs: {
      ...localSession.unifiedTabs,
      [FLOATING_TERMINAL_WORKTREE_ID]: [...existingTabs, rescuedTab]
    },
    tabGroups: {
      ...localSession.tabGroups,
      [FLOATING_TERMINAL_WORKTREE_ID]: existingGroups
    },
    ...(nextLayouts !== localSession.tabGroupLayouts ? { tabGroupLayouts: nextLayouts } : {}),
    ...(nextActiveGroups !== localSession.activeGroupIdByWorktree
      ? { activeGroupIdByWorktree: nextActiveGroups }
      : {})
  }
}

export type RescuePurgedDraftsRuntime = AuxiliaryDraftExportRuntime & {
  state: { workspaceSession: WorkspaceSessionState }
  importedSnapshot: boolean
}

/** Builds floating recovery entries for dirty writable open files in workspaces about to be purged. */
export function rescueDirtyDraftsFromPurgedOwners(
  runtime: RescuePurgedDraftsRuntime,
  session: WorkspaceSessionState,
  partitionId: WorkspaceSessionPartitionId,
  ownerKeys: ReadonlySet<string>,
  onVerifiedExport: () => void
): { rescued: boolean; nextLocalSession: WorkspaceSessionState } {
  const openFilesByWorktree = session.openFilesByWorktree
  if (!openFilesByWorktree) {
    return { rescued: false, nextLocalSession: runtime.state.workspaceSession }
  }
  const originalHostId = executionHostOfPartition(partitionId)
  let nextLocal = runtime.state.workspaceSession
  let rescuedAny = false

  for (const ownerKey of ownerKeys) {
    if (ownerKey === FLOATING_TERMINAL_WORKTREE_ID) {
      continue
    }
    const files = openFilesByWorktree[ownerKey]
    if (!files || files.length === 0) {
      continue
    }
    for (const file of files) {
      if (file.readOnly === true || file.dirtyDraftContent === undefined) {
        continue
      }
      const pair = buildAuxiliaryDraftRecoveryPair({
        dataFile: runtime.dataFile,
        auxFile: file,
        slotKey: 'purged-workspace',
        reason: 'purged-workspace-draft',
        originalHostId,
        originalWorktreeId: ownerKey,
        placementWorkspaceKey: FLOATING_TERMINAL_WORKTREE_ID
      })
      if (!pair) {
        continue
      }
      nextLocal = appendRescuedFileToFloatingSession(nextLocal, pair.openFile)
      runtime.pendingAuxiliaryDraftExports.push(pair.exportRecord)
      rescuedAny = true
    }
  }

  if (!rescuedAny) {
    return { rescued: false, nextLocalSession: runtime.state.workspaceSession }
  }
  if (!runtime.importedSnapshot) {
    enqueueLegacyAuxiliaryDraftRecoveryExports(runtime, onVerifiedExport)
  }
  return { rescued: true, nextLocalSession: nextLocal }
}

export function buildWrittenScopeForRemovedOwners(
  session: WorkspaceSessionState,
  partitionId: WorkspaceSessionPartitionId,
  ownerKeys: ReadonlySet<string>,
  includeFloating: boolean
): WrittenWorkspaceScope | undefined {
  const cachedRefs = cachedSessionRefsForSession(session, partitionId)
  if (!cachedRefs) {
    return undefined
  }
  const refs = new Set<string>()
  for (const key of ownerKeys) {
    cachedRefs.refs.get(key)?.forEach((ref) => refs.add(ref))
  }
  const workspaces = new Set(ownerKeys)
  if (includeFloating) {
    workspaces.add(FLOATING_TERMINAL_WORKTREE_ID)
  }
  return { workspaces, ...(refs.size > 0 ? { refs } : {}) }
}

export function buildPrunedLocalWorktreeSaveScope(
  before: WorkspaceSessionState | undefined,
  after: WorkspaceSessionState,
  removed: readonly string[]
): WrittenWorkspaceScope | undefined {
  if (!before) {
    return undefined
  }
  const ownerKeys = new Set(
    removed.flatMap((worktreeId) => [worktreeId, worktreeWorkspaceKey(worktreeId)])
  )
  const writtenScope = buildWrittenScopeForRemovedOwners(before, 'local', ownerKeys, false)
  if (after !== before) {
    noteSlicedSessionPatch(
      before,
      after,
      [...ownerKeys],
      writtenScope?.refs?.size ? [...writtenScope.refs] : undefined
    )
  }
  return writtenScope
}

export function prepareRescuedRemovalContext(
  runtime: RescuePurgedDraftsRuntime,
  initialSession: WorkspaceSessionState,
  resolved: WorkspaceSessionPartitionId,
  ownerKeys: ReadonlySet<string>,
  rescueDirtyDrafts: boolean,
  onVerifiedExport: (writtenScope: WrittenWorkspaceScope | undefined) => void
): {
  rescued: boolean
  rescuedLocal: boolean
  nextLocalSession: WorkspaceSessionState
  current: WorkspaceSessionState
  writtenScope: WrittenWorkspaceScope | undefined
} {
  let writtenScope: WrittenWorkspaceScope | undefined
  const rescue = rescueDirtyDrafts
    ? rescueDirtyDraftsFromPurgedOwners(runtime, initialSession, resolved, ownerKeys, () =>
        onVerifiedExport(writtenScope)
      )
    : { rescued: false, nextLocalSession: runtime.state.workspaceSession }
  const rescuedLocal = rescue.rescued && resolved === LOCAL_EXECUTION_HOST_ID
  const current = rescuedLocal ? rescue.nextLocalSession : initialSession
  writtenScope = buildWrittenScopeForRemovedOwners(current, resolved, ownerKeys, rescuedLocal)
  return {
    rescued: rescue.rescued,
    rescuedLocal,
    nextLocalSession: rescue.nextLocalSession,
    current,
    writtenScope
  }
}

export function notePurgedOwnerSessionPatch(
  initialSession: WorkspaceSessionState,
  session: WorkspaceSessionState,
  ownerKeys: ReadonlySet<string>,
  rescuedLocal: boolean,
  writtenScope: WrittenWorkspaceScope | undefined
): void {
  const refs = writtenScope?.refs?.size ? [...writtenScope.refs] : undefined
  const patchOwners = rescuedLocal ? [...ownerKeys, FLOATING_TERMINAL_WORKTREE_ID] : [...ownerKeys]
  noteSlicedSessionPatch(initialSession, session, patchOwners, refs)
}
