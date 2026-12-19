import type * as Monaco from 'monaco-editor'
import {
  LOCAL_EXECUTION_HOST_ID,
  toRuntimeExecutionHostId,
  type ExecutionHostId
} from '../../../../../../shared/execution-host/execution-host'
import type { HostRoute } from '../../../../runtime/rpc/targets/runtime-client-target'
import { LOCAL_LSP_HOST_ROUTE } from '../../../../runtime/lsp/lsp-runtime-client'
import type { AppState } from '../../../../store/types'
import { resolveWorkspaceDirectory } from '../../../workspace/paths/workspace-directory'
import { getNavigationModelContext } from '../../navigation/monaco-navigation-context'
import type { LspModelContext } from '../monaco-bridge/lsp-model-context-store'
import {
  lspUriToFilePath,
  normalizeLspUriForMatch
} from '../monaco-bridge/lsp-monaco-protocol-codec'

export type ResolvedLspSourceScope = {
  worktreeId: string | null
  workspaceRoot: string | null
  runtimeEnvironmentId: string | null
  route: HostRoute
  executionHostId: ExecutionHostId
}

function parseWorktreeIdSelector(worktree: string | undefined): string | null {
  return worktree?.startsWith('id:') && worktree.length > 3 ? worktree.slice(3) : null
}

function routeFromRuntimeEnvironmentId(runtimeEnvironmentId: string | null): HostRoute {
  return runtimeEnvironmentId !== null
    ? {
        target: { kind: 'environment', environmentId: runtimeEnvironmentId },
        at: LOCAL_EXECUTION_HOST_ID
      }
    : LOCAL_LSP_HOST_ROUTE
}

export function resolveLspSourceWorkspaceScope(params: {
  state: AppState
  sourceModel: Pick<Monaco.editor.ITextModel, 'uri'> | null
  sourceContext: LspModelContext | null
}): ResolvedLspSourceScope {
  const { state, sourceModel, sourceContext } = params
  const sourcePath =
    sourceContext?.filePath ?? (sourceModel ? lspUriToFilePath(sourceModel.uri.toString()) : null)
  const sourceNorm = sourcePath ? normalizeLspUriForMatch(sourcePath) : null
  const navContext = sourceModel ? getNavigationModelContext(sourceModel.uri.toString()) : null

  let route: HostRoute
  let runtimeEnvironmentId: string | null
  if (sourceContext) {
    route = sourceContext.route
    runtimeEnvironmentId = route.target.kind === 'environment' ? route.target.environmentId : null
  } else {
    const pathMatches =
      sourceNorm !== null
        ? (state.openFiles ?? []).filter(
            (entry) => normalizeLspUriForMatch(entry.filePath) === sourceNorm
          )
        : []
    const distinctHosts = new Set(pathMatches.map((entry) => entry.runtimeEnvironmentId ?? null))
    if (distinctHosts.size > 1) {
      return {
        worktreeId: null,
        workspaceRoot: null,
        runtimeEnvironmentId: null,
        route: LOCAL_LSP_HOST_ROUTE,
        executionHostId: LOCAL_EXECUTION_HOST_ID
      }
    }
    if (distinctHosts.size === 1) {
      runtimeEnvironmentId = [...distinctHosts][0] ?? null
      route = routeFromRuntimeEnvironmentId(runtimeEnvironmentId)
    } else if (
      state.activeWorkspaceExecutionHostId &&
      state.activeWorkspaceExecutionHostId !== LOCAL_EXECUTION_HOST_ID
    ) {
      return {
        worktreeId: null,
        workspaceRoot: null,
        runtimeEnvironmentId: null,
        route: LOCAL_LSP_HOST_ROUTE,
        executionHostId: LOCAL_EXECUTION_HOST_ID
      }
    } else {
      runtimeEnvironmentId = null
      route = LOCAL_LSP_HOST_ROUTE
    }
  }

  const executionHostId: ExecutionHostId =
    runtimeEnvironmentId !== null ? toRuntimeExecutionHostId(runtimeEnvironmentId) : route.at
  const sameHostFiles = (state.openFiles ?? []).filter(
    (entry) => (entry.runtimeEnvironmentId ?? null) === runtimeEnvironmentId
  )
  const explicitFile = sourceContext?.fileId
    ? sameHostFiles.find((entry) => entry.id === sourceContext.fileId)
    : undefined
  const explicitWorktreeId =
    explicitFile?.worktreeId ??
    sourceContext?.worktreeId ??
    parseWorktreeIdSelector(sourceContext?.worktree) ??
    navContext?.worktreeId ??
    null
  const matchingOpenFiles =
    explicitFile !== undefined
      ? [explicitFile]
      : sourceNorm !== null
        ? sameHostFiles.filter(
            (entry) =>
              normalizeLspUriForMatch(entry.filePath) === sourceNorm &&
              (!explicitWorktreeId || entry.worktreeId === explicitWorktreeId)
          )
        : []
  const distinctWorktreeIds = new Set(matchingOpenFiles.map((entry) => entry.worktreeId))
  let matchingOpenFile = matchingOpenFiles.length > 0 ? matchingOpenFiles[0] : undefined
  if (distinctWorktreeIds.size > 1) {
    matchingOpenFile = state.activeFileId
      ? matchingOpenFiles.find((entry) => entry.id === state.activeFileId)
      : undefined
    if (!matchingOpenFile) {
      return {
        worktreeId: null,
        workspaceRoot: null,
        runtimeEnvironmentId,
        route,
        executionHostId
      }
    }
  }

  const activeWorktreeMatchesHost =
    Boolean(state.activeWorktreeId) &&
    (!state.activeWorkspaceExecutionHostId ||
      state.activeWorkspaceExecutionHostId === executionHostId) &&
    (resolveWorkspaceDirectory(state, state.activeWorktreeId!, executionHostId) !== null ||
      resolveWorkspaceDirectory(state, state.activeWorktreeId!) === null)
  const worktreeId =
    explicitWorktreeId ??
    matchingOpenFile?.worktreeId ??
    (activeWorktreeMatchesHost ? (state.activeWorktreeId ?? null) : null)
  const explicitWorktreeRoot =
    sourceContext?.worktree && !sourceContext.worktree.startsWith('id:')
      ? sourceContext.worktree
      : null
  const workspaceRoot =
    sourceContext?.folderPath ??
    (worktreeId ? resolveWorkspaceDirectory(state, worktreeId, executionHostId) : null) ??
    explicitWorktreeRoot ??
    null

  return { worktreeId, workspaceRoot, runtimeEnvironmentId, route, executionHostId }
}
