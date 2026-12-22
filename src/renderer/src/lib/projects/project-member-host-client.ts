import {
  getRepoExecutionHostId,
  parseRoutableExecutionHostId,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import {
  getRuntimePathBasename,
  isWindowsAbsolutePathLike
} from '../../../../shared/file-access/cross-platform-path'
import type { FilesystemPathFlavor } from '../../../../shared/file-access/filesystem-path-flavor'
import { parentHostBrowsePath } from '../../../../shared/file-access/host-browse-paths'
import type { DirEntry } from '../../../../shared/file-listing/directory-entry'
import type { NestedRepoScanResult } from '../../../../shared/project/groups/project-group-types'
import { hasRuntimeRpcErrorCode } from '../../../../shared/remote-runtime/rpc/runtime-rpc-error-code'
import { isFolderRepo } from '../../../../shared/repository/repo-kind'
import type { Repo } from '../../../../shared/repository/repo-types'
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'
import { getProjectSetupRuntimeTarget } from '@/store/projects/project-host-routing'

export type ProbedProjectMemberPath = Awaited<
  ReturnType<typeof window.api.projects.probeMemberPath>
>

type BrowseServerDirProbeResult = {
  resolvedPath: string
  entries: DirEntry[]
  pathFlavor: FilesystemPathFlavor
  isGitRepo?: boolean
}

export function getRemoteMemberBrowseEnvironmentId(
  repo: Pick<Repo, 'connectionId' | 'executionHostId'>
): string | null {
  const parsed = parseRoutableExecutionHostId(getRepoExecutionHostId(repo))
  if (parsed?.kind !== 'runtime' || repo.connectionId) {
    return null
  }
  return parsed.environmentId
}

export function getRemoteMemberBrowserInitialPath(repo: Pick<Repo, 'path' | 'kind'>): string {
  const raw = repo.path.trim()
  if (!raw) {
    return '~'
  }
  if (isFolderRepo(repo)) {
    return raw
  }
  const pathFlavor: FilesystemPathFlavor = isWindowsAbsolutePathLike(raw) ? 'win32' : 'posix'
  return parentHostBrowsePath(raw, pathFlavor) || raw
}

export async function probeProjectMemberPathOnHost(
  hostId: ExecutionHostId,
  rawPath: string
): Promise<ProbedProjectMemberPath> {
  const target = getProjectSetupRuntimeTarget(hostId)
  if (target.kind === 'local') {
    return window.api.projects.probeMemberPath({ path: rawPath })
  }
  try {
    return await callRuntimeRpc<ProbedProjectMemberPath>(
      target,
      'project.probeMemberPath',
      { path: rawPath },
      { timeoutMs: 15_000, wake: true }
    )
  } catch (error) {
    if (!hasRuntimeRpcErrorCode(error, 'method_not_found')) {
      throw error
    }
    // Older remote servers predate `project.probeMemberPath`; inspect `.git` via directory browse.
    const listing = await callRuntimeRpc<BrowseServerDirProbeResult>(
      target,
      'files.browseServerDir',
      { path: rawPath, markGitRepos: true },
      { timeoutMs: 15_000, wake: true }
    )
    const pathFlavor = listing.pathFlavor === 'win32' ? 'windows' : 'posix'
    const isGit =
      listing.isGitRepo === true ||
      listing.entries.some((entry) => entry.name === '.git' && !entry.isSymlink)
    return {
      path: listing.resolvedPath,
      displayName: getRuntimePathBasename(listing.resolvedPath, pathFlavor) || listing.resolvedPath,
      kind: isGit ? 'git' : 'folder'
    }
  }
}

export async function scanProjectFolderReposOnHost(
  hostId: ExecutionHostId,
  folderPath: string
): Promise<NestedRepoScanResult> {
  const target = getProjectSetupRuntimeTarget(hostId)
  if (target.kind === 'local') {
    return window.api.projectGroups.scanNested({ path: folderPath })
  }
  return callRuntimeRpc<NestedRepoScanResult>(
    target,
    'projectGroup.scanNested',
    { path: folderPath },
    { timeoutMs: 20_000, wake: true }
  )
}
