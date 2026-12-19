import {
  getRepoExecutionHostId,
  LOCAL_EXECUTION_HOST_ID,
  type ExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import { projectGroupIdFromRepoId } from '../../../../../shared/folder-workspaces/folder-workspace-worktree'
import { requireLocalRuntimeFileRoute } from '../../../files/file-target'
import {
  comparablePathKey,
  isPathInsideWorkspaceRoot
} from '../../../lsp/descriptor-registry/lsp-project-root-resolver'
import {
  getRuntimeLspSupervisor,
  peekRuntimeLspWorkspaceTrustPolicy
} from '../../../lsp/runtime-lsp-supervisor-registry'
import type { OrcaRuntimeService } from '../../../orca-runtime'
import {
  deriveFolderWorkspaceHost,
  folderCatalogOf
} from '../../../workspaces/catalog/workspace-selector-candidates'
import { InvalidArgumentError } from '../../core'

export type ResolvedLspWorkspaceScope = {
  executionHostId: ExecutionHostId
  workspaceRoot?: string
  repoId?: string
}

function normalizeGitRepoId(repoId: string | undefined): string | undefined {
  return repoId && projectGroupIdFromRepoId(repoId) === null ? repoId : undefined
}

function recordResolvedWorktreeTrust(
  runtime: OrcaRuntimeService,
  target: { executionHostId: ExecutionHostId; worktree: { repoId?: string; path: string } }
): void {
  const repoId = normalizeGitRepoId(target.worktree.repoId)
  if (!repoId) {
    return
  }
  getRuntimeLspSupervisor(runtime)
  peekRuntimeLspWorkspaceTrustPolicy(runtime)?.recordKnownWorktree({
    executionHostId: target.executionHostId,
    repoId,
    path: target.worktree.path
  })
}

export async function resolveLspWorkspaceScope(
  runtime: OrcaRuntimeService,
  scope: { worktree?: string; folderPath?: string },
  options: { requireWorkspace: boolean }
): Promise<ResolvedLspWorkspaceScope> {
  if (scope.worktree) {
    const target = await runtime.resolveRuntimeFileTarget(scope.worktree)
    requireLocalRuntimeFileRoute(target)
    recordResolvedWorktreeTrust(runtime, target)
    return {
      executionHostId: target.executionHostId,
      workspaceRoot: target.worktree.path,
      repoId: normalizeGitRepoId(target.worktree.repoId)
    }
  }

  if (scope.folderPath) {
    const knownOwner = await runtime.resolveKnownWorkspaceFileTarget?.(
      scope.folderPath,
      LOCAL_EXECUTION_HOST_ID
    )
    if (knownOwner) {
      requireLocalRuntimeFileRoute(knownOwner)
      recordResolvedWorktreeTrust(runtime, knownOwner)
      return {
        executionHostId: knownOwner.executionHostId,
        workspaceRoot: knownOwner.worktree.path,
        repoId: normalizeGitRepoId(knownOwner.worktree.repoId)
      }
    }

    const store = runtime.requireStore()
    const repos = store.getRepos?.() ?? []
    const catalog = folderCatalogOf({
      getFolderWorkspaces: store.getFolderWorkspaces?.bind(store),
      getProjectGroups: store.getProjectGroups?.bind(store),
      getRepos: () => repos
    })
    const matchedFolder = catalog.folderWorkspaces
      .filter(
        (folder) =>
          deriveFolderWorkspaceHost(catalog, folder)?.hostId === LOCAL_EXECUTION_HOST_ID &&
          isPathInsideWorkspaceRoot(scope.folderPath!, folder.folderPath)
      )
      .sort(
        (a, b) => comparablePathKey(b.folderPath).length - comparablePathKey(a.folderPath).length
      )[0]
    if (matchedFolder) {
      return {
        executionHostId: LOCAL_EXECUTION_HOST_ID,
        workspaceRoot: matchedFolder.folderPath
      }
    }

    const localRepo = repos
      .filter(
        (repo) =>
          Boolean(repo.path) &&
          getRepoExecutionHostId(repo) === LOCAL_EXECUTION_HOST_ID &&
          isPathInsideWorkspaceRoot(scope.folderPath!, repo.path)
      )
      .sort((a, b) => comparablePathKey(b.path).length - comparablePathKey(a.path).length)[0]
    if (localRepo) {
      recordResolvedWorktreeTrust(runtime, {
        executionHostId: LOCAL_EXECUTION_HOST_ID,
        worktree: { repoId: localRepo.id, path: localRepo.path }
      })
      return {
        executionHostId: LOCAL_EXECUTION_HOST_ID,
        workspaceRoot: localRepo.path,
        repoId: localRepo.id
      }
    }

    if (!options.requireWorkspace) {
      return {
        executionHostId: LOCAL_EXECUTION_HOST_ID,
        workspaceRoot: scope.folderPath
      }
    }

    const nonLocalTwin = catalog.folderWorkspaces.find((folder) =>
      isPathInsideWorkspaceRoot(scope.folderPath!, folder.folderPath)
    )
    if (nonLocalTwin) {
      const nonLocalHostId =
        deriveFolderWorkspaceHost(catalog, nonLocalTwin)?.hostId ??
        getRepoExecutionHostId(nonLocalTwin)
      requireLocalRuntimeFileRoute({ executionHostId: nonLocalHostId })
    }

    const resolvedTarget = await runtime.resolveRuntimeFileTarget(scope.folderPath)
    requireLocalRuntimeFileRoute(resolvedTarget)
    recordResolvedWorktreeTrust(runtime, resolvedTarget)
    return {
      executionHostId: resolvedTarget.executionHostId,
      workspaceRoot: resolvedTarget.worktree.path,
      repoId: normalizeGitRepoId(resolvedTarget.worktree.repoId)
    }
  }

  if (options.requireWorkspace) {
    throw new InvalidArgumentError(
      'LSP workspace operation requires either worktree or folderPath scope'
    )
  }

  return { executionHostId: LOCAL_EXECUTION_HOST_ID }
}
