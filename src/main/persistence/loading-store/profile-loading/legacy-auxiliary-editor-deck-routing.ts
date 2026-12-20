// Host/workspace routing for one-shot 0.6.0 auxiliary editor deck import.

import {
  getRepoExecutionHostId,
  LOCAL_EXECUTION_HOST_ID,
  parseExecutionHostId,
  toRuntimeExecutionHostId,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import { FLOATING_TERMINAL_WORKTREE_ID } from '../../../../shared/workspace/identity/floating-workspace-id'
import {
  folderWorkspaceKey,
  normalizeWorkspaceSessionKeyToWorkspaceId,
  parseWorkspaceKey
} from '../../../../shared/workspace/identity/workspace-scope'
import { parseWorkspaceSessionSalvaging } from '../../../../shared/workspace-session/workspace-session-salvage'
import type {
  PersistedOpenFile,
  WorkspaceSessionState
} from '../../../../shared/workspace-session/workspace-session-state-types'
import { tabSchema } from '../../../../shared/workspace-session/workspace-session-tab-schemas'
import { normalizeWorkspaceSessionPartitionId } from '../../../../shared/workspace-session/teammate-homes-session-partition'
import {
  getExecutionHostIdFromWorktreeHostIdentity,
  getWorktreeIdFromHostIdentity,
  isWorktreeHostIdentity
} from '../../../../shared/worktree/host-qualified-identity'
import { composeWorktreeId, getRepoIdFromWorktreeId } from '../../../../shared/worktree/id'
import type { Tab } from '../../../../shared/workspace-layout/tab-groups/tab-types'
import { loadValidRepoIds } from '../../restoring-sessions/valid-load-repo-ids'
import {
  isPlainRecord,
  mergeAndValidatePrimaryOpenFile,
  salvageAuxiliaryOpenFile,
  salvageMissingPathDirtyAuxiliaryFile
} from './legacy-auxiliary-editor-deck-salvage'

export {
  isPlainRecord,
  mergeAndValidatePrimaryOpenFile,
  salvageAuxiliaryOpenFile,
  salvageMissingPathDirtyAuxiliaryFile
}

export const normalizeRuntimeEnvKey = (value: string | null | undefined): string =>
  value?.trim() || ''

export function parseDeckTabsByWorkspace(rawDeck: Record<string, unknown>): Map<string, Tab[]> {
  const result = new Map<string, Tab[]>()
  const rawTabsMap = rawDeck.deckTabsByWorkspace
  if (!isPlainRecord(rawTabsMap)) {
    return result
  }
  for (const [workspaceKey, rawTabs] of Object.entries(rawTabsMap)) {
    if (!Array.isArray(rawTabs)) {
      continue
    }
    const valid: Tab[] = []
    for (const rawTab of rawTabs) {
      const parsed = tabSchema.safeParse(rawTab)
      if (parsed.success && parsed.data.contentType === 'editor') {
        valid.push(parsed.data)
      }
    }
    if (valid.length > 0) {
      result.set(workspaceKey, valid)
    }
  }
  return result
}

export type AuxiliaryHostRoutingIndex = {
  resolveTarget: (input: {
    rawWorkspaceKey: string
    file: PersistedOpenFile
    matchingTab: Tab | undefined
    sourceHostId: ExecutionHostId
  }) => {
    targetHostId: ExecutionHostId
    targetWorkspaceKey: string
    placeable: boolean
  }
  resolvePlacementWorkspaceKey: (
    rawPlacementKey: string | undefined,
    targetHostId: ExecutionHostId
  ) => string | undefined
}

function collectSessionWorkspaceKeys(session: unknown): Set<string> {
  const keys = new Set<string>()
  if (!isPlainRecord(session)) {
    return keys
  }
  for (const field of ['openFilesByWorktree', 'tabsByWorktree', 'unifiedTabs', 'tabGroups']) {
    const record = session[field]
    if (isPlainRecord(record)) {
      for (const key of Object.keys(record)) {
        keys.add(key)
      }
    }
  }
  return keys
}

function extractStagedCatalogRepos(
  raw: unknown
): { manifest: { payload: { repositories: { id: string }[] } } }[] {
  if (!Array.isArray(raw)) {
    return []
  }
  const out: { manifest: { payload: { repositories: { id: string }[] } } }[] = []
  for (const item of raw) {
    if (!isPlainRecord(item) || !isPlainRecord(item.manifest)) {
      continue
    }
    const payload = item.manifest.payload
    if (!isPlainRecord(payload) || !Array.isArray(payload.repositories)) {
      continue
    }
    const repositories = payload.repositories.filter(
      (repo): repo is { id: string } => isPlainRecord(repo) && typeof repo.id === 'string'
    )
    out.push({ manifest: { payload: { repositories } } })
  }
  return out
}

export function buildAuxiliaryHostRoutingIndex(
  rawProfile: Record<string, unknown>
): AuxiliaryHostRoutingIndex {
  const repos = Array.isArray(rawProfile.repos)
    ? rawProfile.repos.filter(
        (
          repo
        ): repo is {
          id: string
          path?: string
          connectionId?: string | null
          executionHostId?: string | null
        } => isPlainRecord(repo) && typeof repo.id === 'string'
      )
    : []
  const repoHostById = new Map<string, ExecutionHostId>()
  const repoHostByMainWorktreeId = new Map<string, ExecutionHostId>()
  for (const repo of repos) {
    const hostId = getRepoExecutionHostId(repo)
    repoHostById.set(repo.id, hostId)
    if (typeof repo.path === 'string' && repo.path.length > 0) {
      repoHostByMainWorktreeId.set(composeWorktreeId(repo.id, repo.path), hostId)
    }
  }
  const folderHostById = new Map<string, ExecutionHostId>()
  if (Array.isArray(rawProfile.folderWorkspaces)) {
    for (const folder of rawProfile.folderWorkspaces) {
      if (isPlainRecord(folder) && typeof folder.id === 'string') {
        folderHostById.set(
          folder.id,
          getRepoExecutionHostId({
            connectionId: typeof folder.connectionId === 'string' ? folder.connectionId : null,
            executionHostId:
              typeof folder.executionHostId === 'string' ? folder.executionHostId : null
          })
        )
      }
    }
  }
  const worktreeMetaHost = new Map<string, ExecutionHostId>()
  const typedWorktreeMeta: Record<string, { hostId?: string | null }> = {}
  const rawWorktreeMeta = isPlainRecord(rawProfile.worktreeMeta) ? rawProfile.worktreeMeta : {}
  for (const [worktreeId, meta] of Object.entries(rawWorktreeMeta)) {
    if (isPlainRecord(meta)) {
      const hostStr = typeof meta.hostId === 'string' ? meta.hostId : null
      typedWorktreeMeta[worktreeId] = { hostId: hostStr }
      const host = hostStr ? parseExecutionHostId(hostStr)?.id : undefined
      if (host) {
        worktreeMetaHost.set(worktreeId, host)
      }
    }
  }
  const partitionHostByWorkspaceKey = new Map<string, ExecutionHostId>()
  const workspaceSessionsByHostId: Record<string, WorkspaceSessionState | undefined> = {}
  const rawHostSessions = isPlainRecord(rawProfile.workspaceSessionsByHostId)
    ? rawProfile.workspaceSessionsByHostId
    : {}
  for (const [rawHostId, session] of Object.entries(rawHostSessions)) {
    const hostId = normalizeWorkspaceSessionPartitionId(rawHostId)
    const parsedHost = hostId ? parseExecutionHostId(hostId) : null
    if (!hostId || hostId === LOCAL_EXECUTION_HOST_ID || !parsedHost) {
      continue
    }
    const salvaged = parseWorkspaceSessionSalvaging(session)
    if (salvaged.ok) {
      workspaceSessionsByHostId[hostId] = salvaged.value
    }
    for (const key of collectSessionWorkspaceKeys(session)) {
      partitionHostByWorkspaceKey.set(key, parsedHost.id)
    }
  }
  const validRepoIds = loadValidRepoIds(repos, {
    orcadMigrationStagedCatalogs: extractStagedCatalogRepos(
      rawProfile.orcadMigrationStagedCatalogs
    ),
    worktreeMeta: typedWorktreeMeta,
    workspaceSessionsByHostId
  })

  return {
    resolveTarget: ({ rawWorkspaceKey, file, matchingTab, sourceHostId }) => {
      const keySource = rawWorkspaceKey || file.worktreeId
      const hostQualifiedSource = isWorktreeHostIdentity(keySource)
        ? keySource
        : isWorktreeHostIdentity(file.worktreeId)
          ? file.worktreeId
          : null
      const explicitKeyHost = hostQualifiedSource
        ? parseExecutionHostId(getExecutionHostIdFromWorktreeHostIdentity(hostQualifiedSource))?.id
        : undefined
      const bareKey = hostQualifiedSource
        ? getWorktreeIdFromHostIdentity(hostQualifiedSource)
        : keySource
      const targetWorkspaceKey =
        parseWorkspaceKey(bareKey) === null && folderHostById.has(bareKey)
          ? folderWorkspaceKey(bareKey)
          : bareKey
      const parsedWs = parseWorkspaceKey(targetWorkspaceKey)
      const runtimeEnvId = normalizeRuntimeEnvKey(file.runtimeEnvironmentId)
      const tabHost = matchingTab?.executionHostId
        ? parseExecutionHostId(matchingTab.executionHostId)?.id
        : undefined
      const repoId = getRepoIdFromWorktreeId(
        normalizeWorkspaceSessionKeyToWorkspaceId(targetWorkspaceKey)
      )
      const targetHostId: ExecutionHostId =
        targetWorkspaceKey === FLOATING_TERMINAL_WORKTREE_ID
          ? LOCAL_EXECUTION_HOST_ID
          : (explicitKeyHost ??
            tabHost ??
            (runtimeEnvId ? toRuntimeExecutionHostId(runtimeEnvId) : undefined) ??
            partitionHostByWorkspaceKey.get(targetWorkspaceKey) ??
            partitionHostByWorkspaceKey.get(bareKey) ??
            (parsedWs?.type === 'folder'
              ? folderHostById.get(parsedWs.folderWorkspaceId)
              : undefined) ??
            worktreeMetaHost.get(bareKey) ??
            repoHostByMainWorktreeId.get(bareKey) ??
            repoHostById.get(repoId) ??
            sourceHostId)
      const placeable =
        parseExecutionHostId(targetHostId)?.kind === 'runtime' ||
        targetWorkspaceKey === FLOATING_TERMINAL_WORKTREE_ID ||
        parsedWs?.type === 'folder' ||
        validRepoIds.has(repoId)
      return { targetHostId, targetWorkspaceKey, placeable }
    },
    resolvePlacementWorkspaceKey: (rawPlacementKey, targetHostId) => {
      if (!rawPlacementKey) {
        return undefined
      }
      const bare = isWorktreeHostIdentity(rawPlacementKey)
        ? getWorktreeIdFromHostIdentity(rawPlacementKey)
        : rawPlacementKey
      const placementKey =
        parseWorkspaceKey(bare) === null && folderHostById.has(bare)
          ? folderWorkspaceKey(bare)
          : bare
      if (placementKey === FLOATING_TERMINAL_WORKTREE_ID) {
        return targetHostId === LOCAL_EXECUTION_HOST_ID ? placementKey : undefined
      }
      const parsed = parseWorkspaceKey(placementKey)
      if (parsed?.type === 'folder') {
        const folderHost = folderHostById.get(parsed.folderWorkspaceId)
        return folderHost === undefined || folderHost === targetHostId ? placementKey : undefined
      }
      const placementRepoId = getRepoIdFromWorktreeId(
        normalizeWorkspaceSessionKeyToWorkspaceId(placementKey)
      )
      if (
        parseExecutionHostId(targetHostId)?.kind === 'runtime' ||
        validRepoIds.has(placementRepoId)
      ) {
        const repoHost = repoHostById.get(placementRepoId)
        return repoHost === undefined || repoHost === targetHostId ? placementKey : undefined
      }
      return undefined
    }
  }
}
