import path from 'node:path'
import { isTooBroadToPreTrust } from '../../../../shared/agent-launch/permissions/workspace-pretrust-scope'
import {
  canonicalExecutionHostId,
  getRepoExecutionHostId,
  LOCAL_EXECUTION_HOST_ID,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import type { FolderWorkspace } from '../../../../shared/folder-workspaces/folder-workspace-types'
import type { ProjectGroup } from '../../../../shared/project/groups/project-group-types'
import { isFolderRepo } from '../../../../shared/repository/repo-kind'
import type { Repo } from '../../../../shared/repository/repo-types'
import {
  canUseRepoWideTrust,
  isOrcaHookRepoTrusted
} from '../../../../shared/workspace-setup/hooks/orca-hook-trust-entries'
import { projectGroupHookTrustKey } from '../../../../shared/workspace-setup/hooks/workspace-hook-owner'
import type { PersistedTrustedOrcaHooks } from '../../../../shared/workspace-setup/orca-yaml-hook-types'
import { splitWorktreeIdForFilesystem } from '../../../../shared/worktree/id'
import {
  comparablePathKey,
  isPathInsideWorkspaceRoot,
  isWindowsStylePath,
  normalizeHostFilesystemPath
} from '../descriptor-registry/lsp-project-root-resolver'
import {
  normalizeLspExecutionHostKey,
  type LspWorkspaceTrustEvaluation
} from '../session-pool/lsp-session-pool-types'
import { UNTRUSTED_DISALLOWED_LSP_ARGS } from './lsp-command-trust-boundary'
import { subscribeOrcaStoreTrustInvalidation } from './lsp-workspace-trust-invalidation'

export { subscribeOrcaStoreTrustInvalidation }

export type LspTrustResolvedWorktreeItem = {
  readonly repoId: string
  readonly path: string
  readonly hostId?: string | null
}

export type LspWorkspaceTrustStoreView = {
  getSettings(): {
    agentWorkspaceTrustEnabled?: boolean
    floatingTerminalTrustedCwds?: string[]
    workspaceDir?: string
    nestWorkspaces?: boolean
  }
  getRepos(): readonly Repo[]
  getFolderWorkspaces?: () => readonly FolderWorkspace[]
  getProjectGroups?: () => readonly ProjectGroup[]
  getAllWorktreeMeta?: () => Readonly<Record<string, unknown>>
  getAllWorktreeMetaForHost?: (hostId: ExecutionHostId) => Readonly<Record<string, unknown>>
  getUI?: () => { trustedOrcaHooks?: PersistedTrustedOrcaHooks } | undefined
  onSettingsChanged?: (listener: (updates: Record<string, unknown>) => void) => unknown
  onUIChanged?: (
    listener: (ui: { trustedOrcaHooks?: PersistedTrustedOrcaHooks }) => void
  ) => unknown
  onStateWritten?: (listener: (domains?: readonly string[]) => void) => unknown
}

export const TRUSTED_LSP_VERDICT: LspWorkspaceTrustEvaluation = Object.freeze({ trusted: true })
export const UNTRUSTED_LSP_VERDICT: LspWorkspaceTrustEvaluation = Object.freeze({
  trusted: false,
  disallowedArgs: UNTRUSTED_DISALLOWED_LSP_ARGS
})

function isRepoTrustedInOrca(
  repo: Repo,
  allRepos: readonly Repo[],
  trustedHooks: PersistedTrustedOrcaHooks
): boolean {
  if (repo.agentWorkspaceTrust === 'agent-asks') {
    return false
  }
  if (repo.agentWorkspaceTrust === 'pre-trust') {
    return true
  }
  return isOrcaHookRepoTrusted(trustedHooks, allRepos, repo.id, {
    sharedFolderArchive: isFolderRepo(repo)
  })
}

function resolveRepoWorktreeContainerPaths(
  repo: Repo,
  settings: ReturnType<LspWorkspaceTrustStoreView['getSettings']>
): string[] {
  const pathApi = isWindowsStylePath(repo.path) ? path.win32 : path.posix
  const containers: string[] = []
  if (repo.worktreeBasePath?.trim()) {
    const raw = repo.worktreeBasePath.trim()
    containers.push(pathApi.isAbsolute(raw) ? raw : pathApi.resolve(repo.path, raw))
  }
  const wsDir = settings.workspaceDir?.trim()
  if (wsDir && pathApi.isAbsolute(wsDir) && settings.nestWorkspaces !== false) {
    const repoFolderName = pathApi.basename(normalizeHostFilesystemPath(repo.path))
    if (repoFolderName) {
      containers.push(pathApi.join(wsDir, repoFolderName))
    }
  }
  return containers
}

export function evaluateOrcaStoreWorkspaceTrust(params: {
  store: LspWorkspaceTrustStoreView | null | undefined
  rawHostId: string
  projectRoot: string
  homePaths: readonly (string | null | undefined)[]
  extraWorktrees?: readonly LspTrustResolvedWorktreeItem[]
}): { matched: boolean; verdict: LspWorkspaceTrustEvaluation } {
  const { store, rawHostId, projectRoot, homePaths, extraWorktrees } = params
  if (!store || isTooBroadToPreTrust(projectRoot, homePaths)) {
    return { matched: true, verdict: UNTRUSTED_LSP_VERDICT }
  }
  const settings = store.getSettings()
  if (settings.agentWorkspaceTrustEnabled === false) {
    return { matched: true, verdict: UNTRUSTED_LSP_VERDICT }
  }

  const hostId: ExecutionHostId =
    canonicalExecutionHostId(rawHostId.trim()) ?? LOCAL_EXECUTION_HOST_ID
  const rawHostKey = normalizeLspExecutionHostKey(rawHostId)
  const allRepos = store.getRepos()
  const hostRepos = allRepos.filter(
    (repo) => !repo.orcadRetained && getRepoExecutionHostId(repo) === rawHostKey
  )
  const repoById = new Map(hostRepos.map((repo) => [repo.id, repo]))
  const trustedHooks = store.getUI?.()?.trustedOrcaHooks ?? {}
  const matches: { specificity: number; trusted: boolean }[] = []
  const recordMatch = (rootPath: string, trusted: boolean): void => {
    if (isPathInsideWorkspaceRoot(projectRoot, rootPath)) {
      matches.push({ specificity: comparablePathKey(rootPath).length, trusted })
    }
  }

  for (const repo of hostRepos) {
    const trusted = isRepoTrustedInOrca(repo, allRepos, trustedHooks)
    recordMatch(repo.path, trusted)
    for (const container of resolveRepoWorktreeContainerPaths(repo, settings)) {
      recordMatch(container, trusted)
    }
  }

  const metaMap =
    (hostId === rawHostKey ? store.getAllWorktreeMetaForHost?.(hostId) : undefined) ??
    store.getAllWorktreeMeta?.() ??
    {}
  for (const worktreeId of Object.keys(metaMap)) {
    const parsed = splitWorktreeIdForFilesystem(worktreeId)
    const repo = parsed ? repoById.get(parsed.repoId) : undefined
    if (parsed && repo) {
      recordMatch(parsed.worktreePath, isRepoTrustedInOrca(repo, allRepos, trustedHooks))
    }
  }
  for (const wt of extraWorktrees ?? []) {
    const wtHost = wt.hostId ? normalizeLspExecutionHostKey(wt.hostId) : rawHostKey
    const repo = wtHost === rawHostKey ? repoById.get(wt.repoId) : undefined
    if (repo) {
      recordMatch(wt.path, isRepoTrustedInOrca(repo, allRepos, trustedHooks))
    }
  }

  const groups = store.getProjectGroups?.() ?? []
  const groupById = new Map(groups.map((g) => [g.id, g]))
  for (const group of groups) {
    if (group.parentPath && getRepoExecutionHostId(group) === rawHostKey) {
      recordMatch(
        group.parentPath,
        canUseRepoWideTrust(trustedHooks, [], projectGroupHookTrustKey(group))
      )
    }
  }
  for (const folder of store.getFolderWorkspaces?.() ?? []) {
    if (folder.orcadRetained) {
      continue
    }
    const group = groupById.get(folder.projectGroupId)
    const folderHost = getRepoExecutionHostId({
      connectionId: folder.connectionId ?? group?.connectionId,
      executionHostId: folder.executionHostId ?? group?.executionHostId
    })
    if (folderHost === rawHostKey) {
      const groupTrusted = group
        ? canUseRepoWideTrust(trustedHooks, [], projectGroupHookTrustKey(group))
        : false
      recordMatch(folder.folderPath, groupTrusted)
    }
  }

  if (rawHostKey === LOCAL_EXECUTION_HOST_ID) {
    for (const cwd of settings.floatingTerminalTrustedCwds ?? []) {
      if (cwd.trim() && !isTooBroadToPreTrust(cwd, homePaths)) {
        recordMatch(cwd, true)
      }
    }
  }

  if (matches.length === 0) {
    return { matched: false, verdict: UNTRUSTED_LSP_VERDICT }
  }
  matches.sort((a, b) => b.specificity - a.specificity || Number(a.trusted) - Number(b.trusted))
  return {
    matched: true,
    verdict: matches[0].trusted ? TRUSTED_LSP_VERDICT : UNTRUSTED_LSP_VERDICT
  }
}
