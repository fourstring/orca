import { resolveEditorModelOwner } from '@/components/editor/model-lifetime/identity/editor-model-owner'
import { resolveEditorOwnerRoute } from '@/lib/editor/file-operations/editor-file-operation-provenance'
import { LOCAL_LSP_HOST_ROUTE } from '@/runtime/lsp/lsp-runtime-client'
import type { HostRoute } from '@/runtime/rpc/targets/runtime-client-target'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { AppState } from '@/store/types'
import {
  getRepoExecutionHostId,
  LOCAL_EXECUTION_HOST_ID,
  parseExecutionHostId,
  toRuntimeExecutionHostId,
  type ExecutionHostId
} from '../../../../../../shared/execution-host/execution-host'
import type { HostAuthority } from '../../../../../../shared/execution-host/host-authority'
import { isWindowsAbsolutePathLike } from '../../../../../../shared/file-access/cross-platform-path'

const NON_CODE_PLAIN_EXTENSIONS = new Set([
  '.txt',
  '.text',
  '.log',
  '.out',
  '.err',
  '.bak',
  '.tmp',
  '.orig',
  '.rej',
  '.patch',
  '.diff',
  '.lock'
])

export type LspRouteResolutionState = Partial<
  Pick<
    AppState,
    | 'settings'
    | 'activeWorktreeId'
    | 'activeWorkspaceExecutionHostId'
    | 'repos'
    | 'worktreesByRepo'
    | 'detectedWorktreesByRepo'
    | 'folderWorkspaces'
    | 'projectGroups'
    | 'restoredRuntimeHostIdByWorkspaceSessionKey'
    | 'runtimeEnvironments'
    | 'runtimeEnvironmentCatalogHydrated'
    | 'removedRuntimeEnvironmentIds'
  >
>

export type ResolvedLspTargetRoute = {
  route: HostRoute
  routeTargetKind: 'local' | 'environment'
  routeEnvironmentId: string | null
  routeAt: HostAuthority['at']
  clientHostId: ExecutionHostId
}

export function isAbsoluteLspHostPath(pathValue: string): boolean {
  return (
    pathValue.startsWith('/') ||
    isWindowsAbsolutePathLike(pathValue) ||
    /^(file|vscode-remote):/i.test(pathValue)
  )
}

function inferCustomExtensionLanguageId(filePath: string): string | null {
  const normalized = filePath.replace(/\\/g, '/')
  const base = normalized.slice(normalized.lastIndexOf('/') + 1)
  const dotIdx = base.lastIndexOf('.')
  if (dotIdx <= 0) {
    return null
  }
  const ext = base.slice(dotIdx).toLowerCase()
  if (NON_CODE_PLAIN_EXTENSIONS.has(ext)) {
    return null
  }
  const token = ext.slice(1)
  return /^[a-z][a-z0-9_+-]{0,31}$/i.test(token) ? token : null
}

export function normalizeEffectiveLspLanguageId(
  filePath: string,
  rawLanguageId: string | undefined
): string | null {
  const trimmed = rawLanguageId?.trim()
  if (trimmed === 'notebook') {
    return 'json'
  }
  if (trimmed && trimmed !== 'plaintext') {
    return trimmed
  }
  return inferCustomExtensionLanguageId(filePath)
}

function buildResolvedRoute(
  environmentId: string | null,
  hostId: string | null
): ResolvedLspTargetRoute | null {
  const parsedHost = parseExecutionHostId(hostId)
  if (!environmentId && parsedHost?.kind === 'ssh') {
    return null
  }
  if (environmentId) {
    const routeAt = parsedHost?.kind === 'ssh' ? parsedHost.id : LOCAL_EXECUTION_HOST_ID
    return {
      route: {
        target: { kind: 'environment', environmentId },
        at: routeAt
      },
      routeTargetKind: 'environment',
      routeEnvironmentId: environmentId,
      routeAt,
      clientHostId: toRuntimeExecutionHostId(environmentId)
    }
  }
  return {
    route: LOCAL_LSP_HOST_ROUTE,
    routeTargetKind: 'local',
    routeEnvironmentId: null,
    routeAt: LOCAL_EXECUTION_HOST_ID,
    clientHostId: LOCAL_EXECUTION_HOST_ID
  }
}

export function resolveGitHubPrLspRoute(
  state: LspRouteResolutionState,
  prWorktreeKey: string,
  workspaceRootPath?: string
): { resolved: ResolvedLspTargetRoute; repoId: string; repoPath: string } | null {
  const suffix = prWorktreeKey.slice('github-pr:'.length)
  const colonIdx = suffix.lastIndexOf(':')
  const prRepoId = colonIdx > 0 ? suffix.slice(0, colonIdx) : ''
  const byId = (state.repos ?? []).filter((repo) =>
    prRepoId ? repo.id === prRepoId : Boolean(workspaceRootPath && repo.path === workspaceRootPath)
  )
  const matchedRepos =
    byId.length > 1 && workspaceRootPath
      ? byId.filter((repo) => repo.path === workspaceRootPath)
      : byId
  if (matchedRepos.length !== 1) {
    return null
  }
  const repo = matchedRepos[0]
  const parsedHost = parseExecutionHostId(getRepoExecutionHostId(repo))
  if (parsedHost?.kind === 'ssh') {
    return null
  }
  const resolved =
    parsedHost?.kind === 'runtime'
      ? buildResolvedRoute(parsedHost.environmentId, parsedHost.id)
      : buildResolvedRoute(null, LOCAL_EXECUTION_HOST_ID)
  return resolved ? { resolved, repoId: repo.id, repoPath: repo.path } : null
}

export function resolveLspHostRouteForResource(params: {
  state: LspRouteResolutionState
  worktreeId?: string
  workspaceRootPath?: string
  openFile?: Pick<
    OpenFile,
    'worktreeId' | 'runtimeEnvironmentId' | 'externalSshTargetId' | 'operationProvenance'
  >
  explicitOwner?: { environmentId: string | null; hostId: string | null } | null
}): ResolvedLspTargetRoute | null {
  const { state, workspaceRootPath, openFile, explicitOwner } = params
  const effectiveWorktreeId = openFile?.worktreeId ?? params.worktreeId

  let owner: { environmentId: string | null; hostId: string | null } | null = null
  if (openFile) {
    owner = resolveEditorModelOwner(openFile, state)
  } else if (explicitOwner) {
    owner = explicitOwner
  } else if (effectiveWorktreeId && !effectiveWorktreeId.startsWith('github-pr:')) {
    owner = resolveEditorModelOwner({ worktreeId: effectiveWorktreeId }, state)
  }

  if (owner && (owner.environmentId !== null || owner.hostId !== null)) {
    return buildResolvedRoute(owner.environmentId, owner.hostId)
  }

  if (effectiveWorktreeId?.startsWith('github-pr:')) {
    return resolveGitHubPrLspRoute(state, effectiveWorktreeId, workspaceRootPath)?.resolved ?? null
  }

  if (
    effectiveWorktreeId &&
    state.activeWorktreeId === effectiveWorktreeId &&
    state.activeWorkspaceExecutionHostId
  ) {
    const qualified = resolveEditorOwnerRoute(
      state,
      effectiveWorktreeId,
      state.activeWorkspaceExecutionHostId
    )
    if (qualified.kind === 'resolved') {
      return buildResolvedRoute(
        qualified.route.runtimeEnvironmentId,
        qualified.route.executionHostId
      )
    }
  }

  return buildResolvedRoute(null, LOCAL_EXECUTION_HOST_ID)
}
