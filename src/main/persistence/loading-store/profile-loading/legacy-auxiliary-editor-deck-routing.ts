// Host/workspace routing and open-file salvage for one-shot 0.6.0 auxiliary deck import.

import { basename } from 'node:path'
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
import { persistedOpenFileSchema } from '../../../../shared/workspace-session/workspace-session-editor-schema'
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

export const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const normalizeRuntimeEnvKey = (value: string | null | undefined): string =>
  value?.trim() || ''

function sanitizeReadOnlyDraft(file: PersistedOpenFile): PersistedOpenFile {
  if (file.readOnly !== true) {
    return file
  }
  const { dirtyDraftContent: _d, lastKnownDiskSignature: _s, ...rest } = file
  return rest
}

export function salvageAuxiliaryOpenFile(
  rawFile: unknown,
  fallbackWorktreeId: string
): PersistedOpenFile | null {
  const direct = persistedOpenFileSchema.safeParse(rawFile)
  if (direct.success) {
    return sanitizeReadOnlyDraft(direct.data)
  }
  if (
    !isPlainRecord(rawFile) ||
    typeof rawFile.filePath !== 'string' ||
    !rawFile.filePath ||
    typeof rawFile.dirtyDraftContent !== 'string'
  ) {
    return null
  }
  // Never drop an unsaved auxiliary buffer because of a malformed optional field.
  const externalSshTargetId =
    typeof rawFile.externalSshTargetId === 'string' && rawFile.externalSshTargetId.trim().length > 0
      ? rawFile.externalSshTargetId.trim()
      : undefined
  const salvaged = persistedOpenFileSchema.safeParse({
    filePath: rawFile.filePath,
    relativePath:
      typeof rawFile.relativePath === 'string' && rawFile.relativePath.length > 0
        ? rawFile.relativePath
        : basename(rawFile.filePath.replaceAll('\\', '/')) || rawFile.filePath,
    worktreeId:
      typeof rawFile.worktreeId === 'string' && rawFile.worktreeId.length > 0
        ? rawFile.worktreeId
        : fallbackWorktreeId,
    language:
      typeof rawFile.language === 'string' && rawFile.language.length > 0
        ? rawFile.language
        : 'plaintext',
    ...(rawFile.isPreview === true ? { isPreview: true } : {}),
    ...(typeof rawFile.runtimeEnvironmentId === 'string' || rawFile.runtimeEnvironmentId === null
      ? { runtimeEnvironmentId: rawFile.runtimeEnvironmentId }
      : {}),
    ...(rawFile.mirroredFromRuntimeSession === true ? { mirroredFromRuntimeSession: true } : {}),
    ...(externalSshTargetId ? { externalSshTargetId } : {}),
    dirtyDraftContent: rawFile.dirtyDraftContent,
    ...(typeof rawFile.lastKnownDiskSignature === 'string'
      ? { lastKnownDiskSignature: rawFile.lastKnownDiskSignature }
      : {}),
    ...(rawFile.isUntitled === true ? { isUntitled: true } : {}),
    ...(typeof rawFile.deleteUntouchedOnClose === 'boolean'
      ? { deleteUntouchedOnClose: rawFile.deleteUntouchedOnClose }
      : {})
  })
  return salvaged.success ? sanitizeReadOnlyDraft(salvaged.data) : null
}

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
  const typedHostSessions: Record<string, WorkspaceSessionState | undefined> = {}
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
      typedHostSessions[hostId] = salvaged.value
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
    workspaceSessionsByHostId: typedHostSessions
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
    }
  }
}
