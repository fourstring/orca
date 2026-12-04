import type * as Monaco from 'monaco-editor'
import {
  LOCAL_EXECUTION_HOST_ID,
  toRuntimeExecutionHostId,
  type ExecutionHostId
} from '../../../../../../shared/execution-host/execution-host'
import { relativePathInsideRoot } from '../../../../../../shared/file-access/cross-platform-path'
import type { LspExternalDefinitionAllowance } from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { HostRoute } from '../../../../runtime/rpc/targets/runtime-client-target'
import { LOCAL_LSP_HOST_ROUTE } from '../../../../runtime/lsp/lsp-runtime-client'
import type { AppState } from '../../../../store/types'
import { joinPath } from '../../../path'
import { resolveWorkspaceDirectory } from '../../../workspace/paths/workspace-directory'
import type {
  LspExternalDefinitionAllowanceCache,
  LspModelContext
} from '../monaco-bridge/lsp-model-context-store'
import {
  lspUriToFilePath,
  normalizeLspUriForMatch
} from '../monaco-bridge/lsp-monaco-protocol-codec'

export type LspRevealLocation = {
  line: number
  column: number
  matchLength: number
}

export type ResolvedLspNavigationTarget =
  | {
      kind: 'same-model'
      filePath: string
    }
  | {
      kind: 'in-workspace'
      filePath: string
      relativePath: string
      worktreeId: string
      workspaceRoot: string
      runtimeEnvironmentId: string | null
      route: HostRoute
      executionHostId: ExecutionHostId
    }
  | {
      kind: 'external-definition'
      filePath: string
      worktreeId: string
      runtimeEnvironmentId: string | null
      route: HostRoute
      executionHostId: ExecutionHostId
      allowance: LspExternalDefinitionAllowance
    }
  | {
      kind: 'denied'
      filePath: string
      reason: 'unsupported-scheme' | 'no-workspace' | 'no-allowance'
    }

const SUPPORTED_FILE_SCHEMES = new Set(['file', 'vscode-remote'])

export function isSupportedLspNavigationResource(resource: Monaco.Uri): boolean {
  return SUPPORTED_FILE_SCHEMES.has(resource.scheme.toLowerCase())
}

export function isSameModelResource(
  sourceModel: Pick<Monaco.editor.ITextModel, 'uri'> | null,
  resource: Monaco.Uri
): boolean {
  if (!sourceModel) {
    return false
  }
  const sourceUri = sourceModel.uri.toString()
  const targetUri = resource.toString()
  if (sourceUri === targetUri) {
    return true
  }
  return normalizeLspUriForMatch(sourceUri) === normalizeLspUriForMatch(targetUri)
}

export function selectionOrPositionToReveal(
  selectionOrPosition: Monaco.IRange | Monaco.IPosition | undefined
): LspRevealLocation | null {
  if (!selectionOrPosition) {
    return null
  }
  if ('startLineNumber' in selectionOrPosition) {
    const line = Math.max(1, selectionOrPosition.startLineNumber)
    const column = Math.max(1, selectionOrPosition.startColumn)
    const sameLine = selectionOrPosition.endLineNumber === selectionOrPosition.startLineNumber
    const matchLength = sameLine
      ? Math.max(0, selectionOrPosition.endColumn - selectionOrPosition.startColumn)
      : 0
    return { line, column, matchLength }
  }
  return {
    line: Math.max(1, selectionOrPosition.lineNumber),
    column: Math.max(1, selectionOrPosition.column),
    matchLength: 0
  }
}

export function applySameModelReveal(
  editor: Pick<
    Monaco.editor.ICodeEditor,
    'setSelection' | 'revealRangeInCenter' | 'setPosition' | 'revealPositionInCenter' | 'focus'
  >,
  selectionOrPosition: Monaco.IRange | Monaco.IPosition | undefined
): void {
  if (selectionOrPosition) {
    if ('startLineNumber' in selectionOrPosition) {
      editor.setSelection(selectionOrPosition)
      editor.revealRangeInCenter(selectionOrPosition, 1)
    } else {
      editor.setPosition(selectionOrPosition)
      editor.revealPositionInCenter(selectionOrPosition, 1)
    }
  }
  editor.focus()
}

export function lookupExternalDefinitionAllowance(
  cache: LspExternalDefinitionAllowanceCache,
  route: HostRoute,
  filePath: string
): LspExternalDefinitionAllowance | null {
  const byRouteAt = cache.getAllowance(route.at, filePath)
  if (byRouteAt) {
    return byRouteAt
  }
  if (route.target.kind === 'environment') {
    const runtimeHostId = toRuntimeExecutionHostId(route.target.environmentId)
    const byRuntimeHost = cache.getAllowance(runtimeHostId, filePath)
    if (byRuntimeHost) {
      return byRuntimeHost
    }
  }
  if (route.at !== LOCAL_EXECUTION_HOST_ID) {
    return cache.getAllowance(LOCAL_EXECUTION_HOST_ID, filePath)
  }
  return null
}

function resolveWorkspaceScopeFromState(params: {
  state: AppState
  sourceModel: Pick<Monaco.editor.ITextModel, 'uri'> | null
  sourceContext: LspModelContext | null
}): {
  worktreeId: string | null
  workspaceRoot: string | null
  runtimeEnvironmentId: string | null
  route: HostRoute
  executionHostId: ExecutionHostId
} {
  const { state, sourceModel, sourceContext } = params
  const sourcePath =
    sourceContext?.filePath ?? (sourceModel ? lspUriToFilePath(sourceModel.uri.toString()) : null)
  const sourceNorm = sourcePath ? normalizeLspUriForMatch(sourcePath) : null
  const matchingOpenFile =
    sourceNorm !== null
      ? state.openFiles?.find((entry) => normalizeLspUriForMatch(entry.filePath) === sourceNorm)
      : undefined

  const route = sourceContext?.route ?? LOCAL_LSP_HOST_ROUTE
  const runtimeEnvironmentId =
    route.target.kind === 'environment'
      ? route.target.environmentId
      : (matchingOpenFile?.runtimeEnvironmentId ?? null)
  const executionHostId: ExecutionHostId =
    runtimeEnvironmentId !== null ? toRuntimeExecutionHostId(runtimeEnvironmentId) : route.at

  const worktreeId = matchingOpenFile?.worktreeId ?? state.activeWorktreeId ?? null
  const workspaceRoot =
    sourceContext?.folderPath ??
    (worktreeId ? resolveWorkspaceDirectory(state, worktreeId, executionHostId) : null) ??
    (worktreeId ? resolveWorkspaceDirectory(state, worktreeId) : null) ??
    sourceContext?.worktree ??
    null

  return { worktreeId, workspaceRoot, runtimeEnvironmentId, route, executionHostId }
}

function findMatchingOpenEditTab(params: {
  state: AppState
  worktreeId: string
  runtimeEnvironmentId: string | null
  filePath: string
}): { filePath: string; relativePath: string } | null {
  const targetNorm = normalizeLspUriForMatch(params.filePath)
  const existing = params.state.openFiles?.find(
    (entry) =>
      entry.mode === 'edit' &&
      entry.worktreeId === params.worktreeId &&
      (entry.runtimeEnvironmentId ?? null) === params.runtimeEnvironmentId &&
      normalizeLspUriForMatch(entry.filePath) === targetNorm
  )
  return existing ? { filePath: existing.filePath, relativePath: existing.relativePath } : null
}

export function resolveLspNavigationTarget(params: {
  resource: Monaco.Uri
  sourceModel: Pick<Monaco.editor.ITextModel, 'uri'> | null
  sourceContext: LspModelContext | null
  state: AppState
  allowanceCache: LspExternalDefinitionAllowanceCache
}): ResolvedLspNavigationTarget {
  const { resource, sourceModel, sourceContext, state, allowanceCache } = params
  const filePath = lspUriToFilePath(resource.toString())
  if (!isSupportedLspNavigationResource(resource)) {
    return { kind: 'denied', filePath, reason: 'unsupported-scheme' }
  }
  if (isSameModelResource(sourceModel, resource)) {
    return { kind: 'same-model', filePath }
  }

  const scope = resolveWorkspaceScopeFromState({ state, sourceModel, sourceContext })
  if (!scope.worktreeId) {
    return { kind: 'denied', filePath, reason: 'no-workspace' }
  }

  const existingTab = findMatchingOpenEditTab({
    state,
    worktreeId: scope.worktreeId,
    runtimeEnvironmentId: scope.runtimeEnvironmentId,
    filePath
  })

  if (scope.workspaceRoot) {
    const relativePath = relativePathInsideRoot(scope.workspaceRoot, filePath)
    if (relativePath !== null && relativePath.length > 0) {
      return {
        kind: 'in-workspace',
        filePath: existingTab?.filePath ?? joinPath(scope.workspaceRoot, relativePath),
        relativePath: existingTab?.relativePath ?? relativePath,
        worktreeId: scope.worktreeId,
        workspaceRoot: scope.workspaceRoot,
        runtimeEnvironmentId: scope.runtimeEnvironmentId,
        route: scope.route,
        executionHostId: scope.executionHostId
      }
    }
  }

  const allowance = lookupExternalDefinitionAllowance(allowanceCache, scope.route, filePath)
  if (!allowance) {
    return { kind: 'denied', filePath, reason: 'no-allowance' }
  }
  return {
    kind: 'external-definition',
    filePath: existingTab?.filePath ?? filePath,
    worktreeId: scope.worktreeId,
    runtimeEnvironmentId: scope.runtimeEnvironmentId,
    route: scope.route,
    executionHostId: scope.executionHostId,
    allowance
  }
}
