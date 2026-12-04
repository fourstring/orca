import type * as Monaco from 'monaco-editor'
import type {
  LspPosition,
  LspRange,
  LspRequestResponseItem
} from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { LspRuntimeClient } from '../../../../runtime/lsp/lsp-runtime-client'
import type {
  LspExternalDefinitionAllowanceCache,
  LspModelContext,
  LspWorkspaceEditApplier
} from './lsp-model-context-store'
import {
  isAbortOrCancelError,
  isIgnorableLspError,
  lspRangeToMonaco,
  lspUriToMonacoUri,
  monacoPositionToLsp,
  monacoRangeToLsp,
  normalizeLspUriForMatch
} from './lsp-monaco-protocol-codec'

export type LspAdapterRuntimeDeps = {
  monaco: Pick<typeof Monaco, 'Uri' | 'languages' | 'editor' | 'MarkerSeverity' | 'MarkerTag'>
  client: LspRuntimeClient
  allowanceCache: LspExternalDefinitionAllowanceCache
  resolveModelContext: (model: Monaco.editor.ITextModel) => LspModelContext | null
  resolveOpenModelUri: (documentUri: string, context: LspModelContext) => Monaco.Uri
  getWorkspaceEditApplier: () => LspWorkspaceEditApplier | null
}

export function mapModelPositionToLsp(
  context: LspModelContext,
  position: Monaco.IPosition
): LspPosition | null {
  return context.mapPositionToLsp
    ? context.mapPositionToLsp(position)
    : monacoPositionToLsp(position)
}

export function mapModelRangeToLsp(
  context: LspModelContext,
  range: Monaco.IRange
): LspRange | null {
  return context.mapRangeToLsp ? context.mapRangeToLsp(range) : monacoRangeToLsp(range)
}

export function mapLspRangeToModel(
  context: LspModelContext,
  range: LspRange
): Monaco.IRange | null {
  return context.mapRangeFromLsp ? context.mapRangeFromLsp(range) : lspRangeToMonaco(range)
}

export function resolveNavigationTargetUri(
  deps: LspAdapterRuntimeDeps,
  context: LspModelContext,
  lspUri: string
): Monaco.Uri {
  const custom = context.resolveTargetUri?.(lspUri)
  if (custom) {
    return custom
  }
  return deps.resolveOpenModelUri(lspUri, context)
}

export function defaultResolveOpenModelUri(
  monaco: Pick<typeof Monaco, 'Uri'>,
  findModelUri: (documentUri: string, route: LspModelContext['route']) => string | null,
  lspUri: string,
  context: LspModelContext
): Monaco.Uri {
  const openModelUri = findModelUri(lspUri, context.route)
  if (openModelUri) {
    return monaco.Uri.parse(openModelUri)
  }
  if (normalizeLspUriForMatch(lspUri) === normalizeLspUriForMatch(context.documentUri)) {
    return lspUriToMonacoUri(monaco, lspUri)
  }
  return lspUriToMonacoUri(monaco, lspUri)
}

export async function dispatchLspDocumentRequest(
  deps: LspAdapterRuntimeDeps,
  context: LspModelContext,
  method: string,
  lspParams: unknown,
  token: Monaco.CancellationToken,
  options?: { serverId?: string }
): Promise<LspRequestResponseItem[]> {
  if (token.isCancellationRequested) {
    return []
  }
  try {
    const response = await deps.client.request(
      context.route,
      {
        ...(context.worktree ? { worktree: context.worktree } : {}),
        ...(context.folderPath ? { folderPath: context.folderPath } : {}),
        filePath: context.filePath,
        languageId: context.languageId,
        documentUri: context.documentUri,
        ...(options?.serverId ? { serverId: options.serverId } : {}),
        ...(context.isShadowDocument ? { isShadowDocument: true } : {}),
        method,
        lspParams
      },
      { token }
    )
    if (token.isCancellationRequested) {
      return []
    }
    const valid: LspRequestResponseItem[] = []
    for (const item of response.responses) {
      if (item.externalDefinitions?.length) {
        deps.allowanceCache.recordAllowances(item.externalDefinitions)
      }
      if (item.error) {
        if (isIgnorableLspError(item.error)) {
          continue
        }
        continue
      }
      if (item.result !== null && item.result !== undefined) {
        valid.push(item)
      }
    }
    return valid
  } catch (error) {
    if (isAbortOrCancelError(error) || token.isCancellationRequested) {
      return []
    }
    return []
  }
}
