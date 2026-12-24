import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  getRepoExecutionHostId,
  LOCAL_EXECUTION_HOST_ID
} from '../../../../shared/execution-host/execution-host'
import {
  normalizeCustomLspServers,
  parseCustomLspConfigFile
} from '../../../../shared/lsp/server-descriptors/custom-lsp-servers'
import type { CustomLspServerConfig } from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import type { Repo } from '../../../../shared/repository/repo-types'
import type { RuntimeStore } from '../../construction/runtime-store-contract'
import {
  peekLoadedRuntimeLspSupervisor,
  registerRuntimeLspSupervisorInitializer,
  type RuntimeLspSupervisorOwner
} from '../runtime-lsp-supervisor-handle'
import type { LspSessionSupervisor } from '../session-pool/lsp-session-supervisor'
import {
  comparablePathKey,
  isPathInsideWorkspaceRoot,
  normalizeHostFilesystemPath
} from './lsp-project-root-resolver'

type CachedWorkspaceFile = {
  mtimeMs: number
  size: number
  configs: CustomLspServerConfig[]
}

type SyncState = {
  syncAll: () => Promise<void>
  syncWorkspaceRoot: (workspaceRoot: string, repoId?: string) => Promise<void>
}

const syncStatesByRuntime = new WeakMap<RuntimeLspSupervisorOwner, SyncState>()
const WORKSPACE_LSP_CONFIG_PARTS = ['.orca', 'lsp.json'] as const

function findRepoForProjectRoot(
  repos: readonly Repo[],
  projectRoot: string,
  rootToRepoId: ReadonlyMap<string, string>
): Repo | undefined {
  const key = comparablePathKey(projectRoot)
  const mappedRepoId = rootToRepoId.get(key)
  if (mappedRepoId) {
    const mapped = repos.find((repo) => repo.id === mappedRepoId)
    if (mapped) {
      return mapped
    }
  }
  const exact = repos.find((repo) => comparablePathKey(repo.path) === key)
  if (exact) {
    return exact
  }
  return repos.find((repo) => isPathInsideWorkspaceRoot(projectRoot, repo.path))
}

function isLocalHostOwner(owner: {
  connectionId?: string | null
  executionHostId?: string | null
}): boolean {
  return getRepoExecutionHostId(owner) === LOCAL_EXECUTION_HOST_ID
}

type WorkspaceLspFileFs = {
  stat: (filePath: string) => Promise<{ isFile(): boolean; mtimeMs: number; size: number }>
  readFile: (filePath: string, encoding: 'utf8') => Promise<string>
}

const DEFAULT_WORKSPACE_LSP_FS: WorkspaceLspFileFs = { stat, readFile }

async function readWorkspaceLspJson(
  workspaceRoot: string,
  cache: Map<string, CachedWorkspaceFile>,
  fileFs: WorkspaceLspFileFs
): Promise<CustomLspServerConfig[]> {
  const key = comparablePathKey(workspaceRoot)
  const filePath = path.join(workspaceRoot, ...WORKSPACE_LSP_CONFIG_PARTS)
  try {
    const info = await fileFs.stat(filePath)
    if (!info.isFile()) {
      cache.delete(key)
      return []
    }
    const existing = cache.get(key)
    if (existing && existing.mtimeMs === info.mtimeMs && existing.size === info.size) {
      return existing.configs
    }
    const rawText = await fileFs.readFile(filePath, 'utf8')
    const rawJson: unknown = JSON.parse(rawText)
    const parsed = parseCustomLspConfigFile(rawJson)
    cache.set(key, { mtimeMs: info.mtimeMs, size: info.size, configs: parsed })
    return parsed
  } catch {
    cache.delete(key)
    return []
  }
}

export function installRuntimeCustomLspSync(
  runtime: RuntimeLspSupervisorOwner,
  store: Pick<
    RuntimeStore,
    'getSettings' | 'getRepos' | 'getFolderWorkspaces' | 'onSettingsChanged'
  > | null,
  options?: {
    getCachedWorktrees?: () => readonly { id: string; repoId: string; path: string }[]
    fileFs?: WorkspaceLspFileFs
  }
): () => void {
  if (!store) {
    return () => {}
  }

  const fileFs = options?.fileFs ?? DEFAULT_WORKSPACE_LSP_FS
  const fileCache = new Map<string, CachedWorkspaceFile>()
  const rootToRepoId = new Map<string, string>()
  const syncedRoots = new Map<string, { root: string; snapshot: string }>()
  let lastGlobalSnapshot: string | null = null
  let syncQueue: Promise<void> = Promise.resolve()

  const ensureSupervisor = async (): Promise<LspSessionSupervisor> => {
    const existing = peekLoadedRuntimeLspSupervisor(runtime)
    if (existing) {
      return existing
    }
    const { getRuntimeLspSupervisor } = await import('../runtime-lsp-supervisor-registry')
    return getRuntimeLspSupervisor(runtime)
  }

  const syncGlobalDescriptors = async (
    supervisorOverride?: LspSessionSupervisor
  ): Promise<void> => {
    const configs = normalizeCustomLspServers(store.getSettings?.().customLspServers)
    const snapshot = JSON.stringify(configs)
    if (snapshot === lastGlobalSnapshot && !supervisorOverride) {
      return
    }
    const supervisor =
      supervisorOverride ??
      (configs.length > 0 || lastGlobalSnapshot !== null
        ? await ensureSupervisor()
        : peekLoadedRuntimeLspSupervisor(runtime))
    if (!supervisor) {
      return
    }
    supervisor.registry.setCustomServerConfigs(configs)
    lastGlobalSnapshot = snapshot
  }

  const syncRootEntry = async (
    workspaceRoot: string,
    repo: Repo | undefined,
    supervisorOverride?: LspSessionSupervisor
  ): Promise<void> => {
    const normalizedRoot = normalizeHostFilesystemPath(workspaceRoot)
    const key = comparablePathKey(normalizedRoot)
    if (repo) {
      rootToRepoId.set(key, repo.id)
    }
    const fileConfigs = await readWorkspaceLspJson(normalizedRoot, fileCache, fileFs)
    const repoConfigs = normalizeCustomLspServers(repo?.customLspServers)
    const merged = normalizeCustomLspServers([...fileConfigs, ...repoConfigs])
    const snapshot = JSON.stringify(merged)
    const existing = syncedRoots.get(key)
    if (existing?.snapshot === snapshot && !supervisorOverride) {
      return
    }
    const supervisor =
      supervisorOverride ??
      (merged.length > 0 || existing
        ? await ensureSupervisor()
        : peekLoadedRuntimeLspSupervisor(runtime))
    if (!supervisor) {
      return
    }
    supervisor.registry.setWorkspaceCustomServerConfigs(normalizedRoot, merged)
    if (merged.length > 0) {
      syncedRoots.set(key, { root: normalizedRoot, snapshot })
    } else {
      syncedRoots.delete(key)
    }
  }

  const runSyncAll = async (supervisorOverride?: LspSessionSupervisor): Promise<void> => {
    await syncGlobalDescriptors(supervisorOverride)
    const repos = (store.getRepos?.() ?? []).filter((repo) => isLocalHostOwner(repo))
    const repoById = new Map(repos.map((repo) => [repo.id, repo]))
    const roots = new Map<string, { root: string; repo?: Repo }>()
    const addRoot = (rootPath: string, repo?: Repo): void => {
      if (!rootPath) {
        return
      }
      const normalized = normalizeHostFilesystemPath(rootPath)
      roots.set(comparablePathKey(normalized), { root: normalized, repo })
    }
    for (const repo of repos) {
      addRoot(repo.path, repo)
    }
    for (const folder of store.getFolderWorkspaces?.() ?? []) {
      if (isLocalHostOwner(folder)) {
        addRoot(folder.folderPath)
      }
    }
    for (const worktree of options?.getCachedWorktrees?.() ?? []) {
      const owner = repoById.get(worktree.repoId)
      if (owner) {
        addRoot(worktree.path, owner)
      }
    }
    for (const entry of roots.values()) {
      await syncRootEntry(entry.root, entry.repo, supervisorOverride)
    }
    const supervisor = supervisorOverride ?? peekLoadedRuntimeLspSupervisor(runtime)
    for (const [key, synced] of syncedRoots.entries()) {
      if (!roots.has(key)) {
        supervisor?.registry.setWorkspaceCustomDescriptors(synced.root, [])
        syncedRoots.delete(key)
      }
    }
  }

  const enqueue = (task: () => Promise<void>): Promise<void> => {
    syncQueue = syncQueue.then(task, task)
    return syncQueue
  }

  registerRuntimeLspSupervisorInitializer(runtime, (supervisor) => {
    void syncGlobalDescriptors(supervisor)
  })

  const state: SyncState = {
    syncAll: () => enqueue(() => runSyncAll()),
    syncWorkspaceRoot: (workspaceRoot: string, repoId?: string) =>
      enqueue(async () => {
        const repos = (store.getRepos?.() ?? []).filter((repo) => isLocalHostOwner(repo))
        const repo =
          (repoId ? repos.find((candidate) => candidate.id === repoId) : undefined) ??
          findRepoForProjectRoot(repos, workspaceRoot, rootToRepoId)
        await syncRootEntry(workspaceRoot, repo)
      })
  }
  syncStatesByRuntime.set(runtime, state)

  const unsubscribeSettings =
    store.onSettingsChanged?.((updates) => {
      if ('customLspServers' in updates) {
        void state.syncAll()
      }
    }) ?? (() => {})

  // Skip no-op startup sync so empty runtimes do not fire deferred settings reads.
  const hasInitialSyncWork =
    peekLoadedRuntimeLspSupervisor(runtime) !== undefined ||
    normalizeCustomLspServers(store.getSettings?.().customLspServers).length > 0 ||
    (store.getRepos?.() ?? []).some((repo) => isLocalHostOwner(repo)) ||
    (store.getFolderWorkspaces?.() ?? []).some((folder) => isLocalHostOwner(folder))

  if (hasInitialSyncWork) {
    void state.syncAll()
  }
  return () => {
    unsubscribeSettings()
    syncStatesByRuntime.delete(runtime)
  }
}

export function notifyRuntimeCustomLspReposChanged(runtime: RuntimeLspSupervisorOwner): void {
  void syncStatesByRuntime.get(runtime)?.syncAll()
}

export async function syncWorkspaceCustomLspForRoot(
  runtime: RuntimeLspSupervisorOwner,
  workspaceRoot?: string,
  repoId?: string
): Promise<void> {
  const state = syncStatesByRuntime.get(runtime)
  if (!state) {
    return
  }
  await (workspaceRoot ? state.syncWorkspaceRoot(workspaceRoot, repoId) : state.syncAll())
}
