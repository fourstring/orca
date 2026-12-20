import type * as Monaco from 'monaco-editor'
import type { ExecutionHostId } from '../../../../../../shared/execution-host/execution-host'
import { relativePathInsideRoot } from '../../../../../../shared/file-access/cross-platform-path'
import type { LspExternalDefinitionAllowance } from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { HostRoute } from '../../../../runtime/rpc/targets/runtime-client-target'
import type { AppState } from '../../../../store/types'
import { joinPath } from '../../../path'
import type {
  LspExternalDefinitionAllowanceCache,
  LspModelContext
} from '../monaco-bridge/lsp-model-context-store'
import {
  lspUriToFilePath,
  normalizeLspUriForMatch
} from '../monaco-bridge/lsp-monaco-protocol-codec'
import { resolveLspSourceWorkspaceScope } from './lsp-source-workspace-scope'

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
  return cache.getAllowanceForRoute(route, filePath)
}

function findMatchingOpenEditTab(params: {
  state: AppState
  worktreeId: string
  runtimeEnvironmentId: string | null
  filePath: string
  externalLspOnly?: boolean
}): { filePath: string; relativePath: string } | null {
  const targetNorm = normalizeLspUriForMatch(params.filePath)
  const existing = params.state.openFiles?.find((entry) => {
    const isExternal = entry.readOnly === true && Boolean(entry.lspExternalDefinitionToken)
    if (params.externalLspOnly === true ? !isExternal : isExternal) {
      return false
    }
    return (
      entry.mode === 'edit' &&
      entry.worktreeId === params.worktreeId &&
      (entry.runtimeEnvironmentId ?? null) === params.runtimeEnvironmentId &&
      normalizeLspUriForMatch(entry.filePath) === targetNorm
    )
  })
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

  const scope = resolveLspSourceWorkspaceScope({ state, sourceModel, sourceContext })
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
  const existingExternalTab = findMatchingOpenEditTab({
    state,
    worktreeId: scope.worktreeId,
    runtimeEnvironmentId: scope.runtimeEnvironmentId,
    filePath,
    externalLspOnly: true
  })
  return {
    kind: 'external-definition',
    filePath: existingExternalTab?.filePath ?? filePath,
    worktreeId: scope.worktreeId,
    runtimeEnvironmentId: scope.runtimeEnvironmentId,
    route: scope.route,
    executionHostId: scope.executionHostId,
    allowance
  }
}
