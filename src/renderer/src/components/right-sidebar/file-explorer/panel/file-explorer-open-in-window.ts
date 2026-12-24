import type { ExplicitOpenFileDirectSource } from '@/components/link-actions/explicit-open-file-direct'
import { isDesktopExplicitOpenAvailable } from '@/components/link-actions/explicit-open-file-link'
import {
  displayForExplicitOpenWorkspace,
  refuseExplicitOpen
} from '@/components/link-actions/explicit-open-file-resolve'
import { statUserOpenedPath } from '@/lib/files/access/user-opened-local-path'
import type { FileSearchResultOwner } from '@/lib/files/search/file-search-result-owner'
import { workspaceFileRoot } from '@/lib/files/search/workspace-file-root'
import { refuseStoppedWslHostFile } from '@/runtime/files/reads/runtime-file-wsl-host-open'
import { useAppStore } from '@/store/index'
import { detectLanguage } from '../../../../../../shared/editor-language/editor-language-detect'
import {
  LOCAL_EXECUTION_HOST_ID,
  parseExecutionHostId,
  toSshExecutionHostId,
  type ExecutionHostId
} from '../../../../../../shared/execution-host/execution-host'
import { isUncHostAccessCancelledError } from '../../../../../../shared/file-access/local-file-access'
import type { ExplicitOpenFilePosition } from '../../../../../../shared/window-ownership/window-open-file'
import {
  getFileExplorerOperationExecutionHostId,
  getFileExplorerOperationOwner,
  requireMatchingFileExplorerOperationRoute
} from '../navigation/file-explorer-operation-owner'
import { fileExplorerNodeTabRelativePath } from '../tree/file-explorer-directory-listing'
import type { FileExplorerOperationOwner, TreeNode } from '../tree/file-explorer-types'

function resolveExplicitHostAndResource(
  owner: FileExplorerOperationOwner,
  filePath: string,
  relativePath: string
): {
  readonly executionHostId: ExecutionHostId
  readonly runtimeEnvironmentId?: string
  readonly externalSshTargetId?: string
  readonly readOnly?: true
} | null {
  switch (owner.kind) {
    case 'local':
      return { executionHostId: LOCAL_EXECUTION_HOST_ID }
    case 'ssh':
      return {
        executionHostId: toSshExecutionHostId(owner.connectionId),
        ...(relativePath === filePath ? { externalSshTargetId: owner.connectionId } : {})
      }
    case 'runtime': {
      const parsed = parseExecutionHostId(owner.executionHostId)
      if (parsed?.kind !== 'runtime' || parsed.environmentId !== owner.environmentId) {
        return null
      }
      return {
        executionHostId: owner.executionHostId,
        runtimeEnvironmentId: owner.environmentId,
        ...(owner.readOnly ? { readOnly: true } : {})
      }
    }
    case 'unresolved':
      return null
  }
}

export function buildFileExplorerExplicitOpenSource(params: {
  readonly worktreeId: string | null | undefined
  readonly filePath: string
  readonly relativePath: string
  readonly languageName: string
  readonly operationOwner: FileExplorerOperationOwner | undefined
  readonly isSymlink?: boolean
  readonly position?: ExplicitOpenFilePosition
}): ExplicitOpenFileDirectSource | undefined {
  const { worktreeId, filePath, relativePath, languageName, operationOwner, isSymlink, position } =
    params
  if (!worktreeId || !operationOwner || !isDesktopExplicitOpenAvailable()) {
    return undefined
  }
  try {
    requireMatchingFileExplorerOperationRoute(worktreeId, operationOwner)
  } catch {
    return undefined
  }
  const resolvedHost = resolveExplicitHostAndResource(operationOwner, filePath, relativePath)
  if (!resolvedHost) {
    return undefined
  }
  return {
    kind: 'direct',
    worktreeId,
    filePath,
    relativePath,
    language: detectLanguage(languageName),
    executionHostId: resolvedHost.executionHostId,
    ...(resolvedHost.runtimeEnvironmentId
      ? { runtimeEnvironmentId: resolvedHost.runtimeEnvironmentId }
      : {}),
    ...(resolvedHost.externalSshTargetId
      ? { externalSshTargetId: resolvedHost.externalSshTargetId }
      : {}),
    ...(resolvedHost.readOnly ? { readOnly: true } : {}),
    ...(position ? { position } : {}),
    refineOnOpen: async (resolved, isCurrent, t) => {
      let route: ReturnType<typeof requireMatchingFileExplorerOperationRoute>
      try {
        route = requireMatchingFileExplorerOperationRoute(worktreeId, operationOwner)
      } catch {
        return refuseExplicitOpen('unresolved_host', t)
      }
      if (
        operationOwner.kind === 'runtime' &&
        refuseStoppedWslHostFile(
          { target: route.target, connectionId: route.connectionId },
          filePath,
          true
        )
      ) {
        return { ok: false }
      }
      const display = displayForExplicitOpenWorkspace(resolvedHost.executionHostId, worktreeId)
      if (!display) {
        return refuseExplicitOpen('host_unavailable', t)
      }
      let nextRelativePath = resolved.file.relativePath
      let nextSshTarget = resolved.file.externalSshTargetId
      if (isSymlink) {
        const state = useAppStore.getState()
        const worktree = state.getKnownWorktreeById(
          worktreeId,
          state.activeWorkspaceExecutionHostId ?? undefined
        )
        const worktreePath = workspaceFileRoot(worktree)
        try {
          const stat = await statUserOpenedPath(
            {
              target: route.target,
              worktreeId,
              worktreePath,
              connectionId: route.connectionId
            },
            filePath
          )
          if (!isCurrent()) {
            return { ok: false }
          }
          if (stat.isDirectory) {
            return refuseExplicitOpen('directory', t)
          }
          if (stat.escapesWorktree) {
            nextRelativePath = filePath
            if (operationOwner.kind === 'ssh') {
              nextSshTarget = operationOwner.connectionId
            }
          }
        } catch (error) {
          if (!isCurrent() || isUncHostAccessCancelledError(error)) {
            return { ok: false }
          }
        }
      }
      return {
        ok: true,
        resolved: {
          ...resolved,
          origin: { display },
          display,
          file: {
            ...resolved.file,
            relativePath: nextRelativePath,
            ...(nextSshTarget ? { externalSshTargetId: nextSshTarget } : {})
          }
        }
      }
    }
  }
}

export function buildFileExplorerNodeExplicitOpenSource(
  node: TreeNode,
  worktreeId: string | null | undefined
): ExplicitOpenFileDirectSource | undefined {
  if (node.isDirectory) {
    return undefined
  }
  return buildFileExplorerExplicitOpenSource({
    worktreeId,
    filePath: node.path,
    relativePath: fileExplorerNodeTabRelativePath(node),
    languageName: node.name,
    operationOwner: node.operationOwner,
    isSymlink: node.isSymlink
  })
}

export function buildFileExplorerSearchResultExplicitOpenSource(params: {
  readonly filePath: string
  readonly relativePath: string
  readonly owner: FileSearchResultOwner | null | undefined
  readonly position?: ExplicitOpenFilePosition
}): ExplicitOpenFileDirectSource | undefined {
  const { filePath, relativePath, owner, position } = params
  if (!owner) {
    return undefined
  }
  const operationOwner = getFileExplorerOperationOwner(owner.worktreeId)
  const currentHostId = getFileExplorerOperationExecutionHostId(operationOwner)
  const currentEnvId = operationOwner.kind === 'runtime' ? operationOwner.environmentId : null
  if (
    !currentHostId ||
    owner.executionHostId !== currentHostId ||
    owner.runtimeEnvironmentId !== currentEnvId
  ) {
    return undefined
  }
  return buildFileExplorerExplicitOpenSource({
    worktreeId: owner.worktreeId,
    filePath,
    relativePath,
    languageName: relativePath,
    operationOwner,
    position
  })
}
