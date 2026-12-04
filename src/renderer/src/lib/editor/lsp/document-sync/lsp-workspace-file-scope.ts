import { useMemo } from 'react'
import { useAppStore } from '@/store/index'
import { selectWorktreesByRepo } from '@/store/workspaces/catalog/workspace-record-fields'
import {
  getRepoExecutionHostId,
  LOCAL_EXECUTION_HOST_ID,
  parseExecutionHostId,
  toRuntimeExecutionHostId,
  type ExecutionHostId
} from '../../../../../../shared/execution-host/execution-host'
import { isWindowsAbsolutePathLike } from '../../../../../../shared/file-access/cross-platform-path'
import { filePathToLspUri } from '../../../../../../shared/lsp/uri-mapping/lsp-document-uri-codec'
import { parseWorkspaceKey } from '../../../../../../shared/workspace/identity/workspace-scope'
import { resolveEditorModelOwner } from '@/components/editor/model-lifetime/identity/editor-model-owner'
import { joinPath } from '@/lib/path'
import { resolveWorkspaceDirectory } from '@/lib/workspace/paths/workspace-directory'
import { LOCAL_LSP_HOST_ROUTE } from '@/runtime/lsp/lsp-runtime-client'
import type { HostRoute } from '@/runtime/rpc/targets/runtime-client-target'
import { toRuntimeWorktreeSelector } from '@/runtime/rpc/targets/runtime-worktree-selector'
import type { WorkspaceResource } from '@/lib/workspace/ownership/workspace-copy-owner'
import type { LspModelContext } from '../monaco-bridge/lsp-model-context-store'

export type LspResourceOwnerHint = {
  worktreeId?: string
  runtimeEnvironmentId?: string | null
  externalSshTargetId?: string | null
  capturedEnvironmentId?: string | null
  capturedHostId?: string | null
}

export function toLspResourceOwnerHint(
  noteSource?: WorkspaceResource
): LspResourceOwnerHint | null {
  if (!noteSource || typeof noteSource !== 'object') {
    return null
  }
  const gen =
    'operationProvenance' in noteSource && noteSource.operationProvenance
      ? noteSource.operationProvenance.generation
      : undefined
  return {
    worktreeId:
      'worktreeId' in noteSource && typeof noteSource.worktreeId === 'string'
        ? noteSource.worktreeId
        : undefined,
    runtimeEnvironmentId:
      'runtimeEnvironmentId' in noteSource &&
      (typeof noteSource.runtimeEnvironmentId === 'string' ||
        noteSource.runtimeEnvironmentId === null)
        ? noteSource.runtimeEnvironmentId
        : undefined,
    externalSshTargetId:
      'externalSshTargetId' in noteSource &&
      (typeof noteSource.externalSshTargetId === 'string' ||
        noteSource.externalSshTargetId === null)
        ? noteSource.externalSshTargetId
        : undefined,
    capturedEnvironmentId: gen ? gen.route.runtimeEnvironmentId : undefined,
    capturedHostId: gen ? (gen.authority?.at ?? gen.route.executionHostId) : undefined
  }
}

/** Stabilizes `noteSource` to primitive owner fields so `isDirty` / reload-nonce updates never churn LSP attachments. */
export function useStableLspResourceOwnerHint(
  noteSource?: WorkspaceResource
): LspResourceOwnerHint | null {
  const hint = toLspResourceOwnerHint(noteSource)
  const hasHint = hint !== null
  const worktreeId = hint?.worktreeId
  const runtimeEnvironmentId = hint?.runtimeEnvironmentId
  const externalSshTargetId = hint?.externalSshTargetId
  const capturedEnvironmentId = hint?.capturedEnvironmentId
  const capturedHostId = hint?.capturedHostId

  return useMemo(() => {
    if (!hasHint) {
      return null
    }
    return {
      worktreeId,
      runtimeEnvironmentId,
      externalSshTargetId,
      capturedEnvironmentId,
      capturedHostId
    }
  }, [
    hasHint,
    worktreeId,
    runtimeEnvironmentId,
    externalSshTargetId,
    capturedEnvironmentId,
    capturedHostId
  ])
}

export type LspWorkspaceFileScopeInput = {
  filePath: string
  languageId: string
  worktreeId?: string
  workspaceRootPath?: string
  fileId?: string
  requireEditMode?: boolean
  resourceOwner?: LspResourceOwnerHint | null
}

function isAbsoluteHostPath(pathValue: string): boolean {
  return (
    pathValue.startsWith('/') ||
    isWindowsAbsolutePathLike(pathValue) ||
    /^(file|vscode-remote):/i.test(pathValue)
  )
}

function resolveGitHubPrWorkspaceScope(
  state: ReturnType<typeof useAppStore.getState>,
  prWorktreeKey: string,
  workspaceRootPath: string | undefined,
  resolveAbsolute: (root: string) => string | null,
  languageId: string
): LspModelContext | null {
  if (!workspaceRootPath) {
    return null
  }
  const suffix = prWorktreeKey.slice('github-pr:'.length)
  const colonIdx = suffix.lastIndexOf(':')
  const prRepoId = colonIdx > 0 ? suffix.slice(0, colonIdx) : ''
  const byId = (state.repos ?? []).filter((repo) =>
    prRepoId ? repo.id === prRepoId : repo.path === workspaceRootPath
  )
  const matchedRepos =
    byId.length > 1 ? byId.filter((repo) => repo.path === workspaceRootPath) : byId
  if (matchedRepos.length !== 1) {
    return null
  }
  const repo = matchedRepos[0]
  const parsedHost = parseExecutionHostId(getRepoExecutionHostId(repo))
  if (parsedHost?.kind === 'ssh') {
    return null
  }
  const route: HostRoute =
    parsedHost?.kind === 'runtime'
      ? {
          target: { kind: 'environment', environmentId: parsedHost.environmentId },
          at: LOCAL_EXECUTION_HOST_ID
        }
      : LOCAL_LSP_HOST_ROUTE
  const resolvedPath = resolveAbsolute(workspaceRootPath)
  if (!resolvedPath) {
    return null
  }
  const repoWorktrees = selectWorktreesByRepo(state)[repo.id] ?? []
  const matchedWorktree =
    repoWorktrees.find((wt) => wt.path === workspaceRootPath) ??
    (workspaceRootPath === repo.path ? repoWorktrees.find((wt) => wt.isMainWorktree) : undefined)
  return {
    route,
    ...(matchedWorktree
      ? { worktree: toRuntimeWorktreeSelector(matchedWorktree.id) }
      : { folderPath: workspaceRootPath }),
    filePath: resolvedPath,
    languageId,
    documentUri: filePathToLspUri(resolvedPath)
  }
}

export function resolveLspWorkspaceFileScope(
  params: LspWorkspaceFileScopeInput
): LspModelContext | null {
  const { filePath, languageId, worktreeId, workspaceRootPath, fileId, requireEditMode } = params
  if (!filePath || !languageId || languageId === 'plaintext') {
    return null
  }
  const state = useAppStore.getState()
  const openFile = fileId ? state.openFiles?.find((entry) => entry.id === fileId) : undefined
  if (openFile?.isUntitled || (requireEditMode && openFile && openFile.mode !== 'edit')) {
    return null
  }

  const resolveAbsolute = (rootFallback: string | null | undefined): string | null => {
    if (isAbsoluteHostPath(filePath)) {
      return filePath
    }
    return rootFallback ? joinPath(rootFallback, filePath) : null
  }

  const effectiveWorktreeId = openFile?.worktreeId ?? params.resourceOwner?.worktreeId ?? worktreeId
  if (effectiveWorktreeId?.startsWith('github-pr:')) {
    return resolveGitHubPrWorkspaceScope(
      state,
      effectiveWorktreeId,
      workspaceRootPath,
      resolveAbsolute,
      languageId
    )
  }

  let owner: { environmentId: string | null; hostId: string | null } | null = null
  if (openFile) {
    owner = resolveEditorModelOwner(openFile, state)
  } else if (params.resourceOwner?.capturedHostId !== undefined) {
    owner = {
      environmentId: params.resourceOwner.capturedEnvironmentId ?? null,
      hostId: params.resourceOwner.capturedHostId ?? null
    }
  } else if (effectiveWorktreeId) {
    owner = resolveEditorModelOwner(
      {
        worktreeId: effectiveWorktreeId,
        runtimeEnvironmentId: params.resourceOwner?.runtimeEnvironmentId ?? undefined,
        externalSshTargetId: params.resourceOwner?.externalSshTargetId ?? undefined
      },
      state
    )
  }

  let route: HostRoute = LOCAL_LSP_HOST_ROUTE
  let executionHostId: ExecutionHostId = LOCAL_EXECUTION_HOST_ID
  if (owner) {
    const parsedHost = parseExecutionHostId(owner.hostId)
    if (!owner.environmentId && parsedHost?.kind === 'ssh') {
      return null
    }
    if (owner.environmentId) {
      const at = parsedHost?.kind === 'ssh' ? parsedHost.id : LOCAL_EXECUTION_HOST_ID
      route = { target: { kind: 'environment', environmentId: owner.environmentId }, at }
      executionHostId =
        parsedHost?.kind === 'ssh' ? parsedHost.id : toRuntimeExecutionHostId(owner.environmentId)
    }
  }

  if (!effectiveWorktreeId) {
    if (!workspaceRootPath) {
      return null
    }
    const resolvedPath = resolveAbsolute(workspaceRootPath)
    return resolvedPath
      ? {
          route,
          folderPath: workspaceRootPath,
          filePath: resolvedPath,
          languageId,
          documentUri: filePathToLspUri(resolvedPath)
        }
      : null
  }

  const workspaceScope = parseWorkspaceKey(effectiveWorktreeId)
  if (workspaceScope?.type === 'folder') {
    const folderPath =
      resolveWorkspaceDirectory(state, effectiveWorktreeId, executionHostId) ?? workspaceRootPath
    const resolvedPath = resolveAbsolute(folderPath)
    return folderPath && resolvedPath
      ? {
          route,
          folderPath,
          filePath: resolvedPath,
          languageId,
          documentUri: filePathToLspUri(resolvedPath)
        }
      : null
  }

  const worktreeDir =
    workspaceRootPath ?? resolveWorkspaceDirectory(state, effectiveWorktreeId, executionHostId)
  const resolvedPath = resolveAbsolute(worktreeDir)
  return resolvedPath
    ? {
        route,
        worktree: toRuntimeWorktreeSelector(effectiveWorktreeId),
        filePath: resolvedPath,
        languageId,
        documentUri: filePathToLspUri(resolvedPath)
      }
    : null
}
