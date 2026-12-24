import type * as Monaco from 'monaco-editor'
import type {
  LspPosition,
  LspRange
} from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { LspRuntimeClient } from '../../../../runtime/lsp/lsp-runtime-client'
import { requestReadyLspDocument, type LspValidatedResponse } from './lsp-ready-document-request'
import type {
  LspExternalDefinitionAllowanceCache,
  LspModelContext,
  LspWorkspaceEditApplier
} from './lsp-model-context-store'
import { isManagedDiffModelUri } from '../../../../../../shared/lsp/uri-mapping/lsp-document-uri-codec'
import {
  lspRangeToMonaco,
  lspUriToMonacoUri,
  monacoPositionToLsp,
  monacoRangeToLsp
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
  if (openModelUri && (!isManagedDiffModelUri(openModelUri) || openModelUri === context.modelUri)) {
    return monaco.Uri.parse(openModelUri)
  }
  return lspUriToMonacoUri(monaco, lspUri)
}

export async function dispatchLspDocumentRequest(
  deps: LspAdapterRuntimeDeps,
  context: LspModelContext,
  method: string,
  lspParams: unknown,
  token: Monaco.CancellationToken,
  options?: { serverId?: string; isCurrent?: () => boolean }
): Promise<LspValidatedResponse[]> {
  const result = await requestReadyLspDocument(deps.client, context, method, lspParams, {
    ...options,
    token,
    allowanceCache: deps.allowanceCache
  })
  return result.status === 'ok' ? result.responses.filter((item) => item.isCurrent()) : []
}
