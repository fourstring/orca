import type * as Monaco from 'monaco-editor'
import type { LspRuntimeClient } from '../../../../runtime/lsp/lsp-runtime-client'
import { currentDocumentSnapshot } from './lsp-ready-document-request'
import {
  buildLanguageCapabilityProfile,
  hasLiveLspCapabilityForDocument,
  type LspTreeSitterFallbackCapability
} from './lsp-capability-matcher'
import {
  setLspSemanticTokensActiveForModel,
  type LspModelContext,
  type LspModelContextEntry
} from './lsp-model-context-store'

const FALLBACK_CAPABILITY_TO_LSP_METHOD: Record<LspTreeSitterFallbackCapability, string> = {
  definition: 'textDocument/definition',
  references: 'textDocument/references',
  documentSymbol: 'textDocument/documentSymbol',
  hover: 'textDocument/hover',
  documentHighlight: 'textDocument/documentHighlight'
}

function isHostRecoveringForRoute(
  client: LspRuntimeClient,
  route: LspModelContext['route']
): boolean {
  return (
    client.isHostRecovering?.(route) === true ||
    client
      .getTrackedOpenDocuments(route)
      .some((doc) => client.getDocumentSyncSnapshot(route, doc.documentUri)?.hostRecovering)
  )
}

export function hasReadyLspFallbackCapability(params: {
  client: LspRuntimeClient
  context: LspModelContext | null
  capability: LspTreeSitterFallbackCapability
}): boolean {
  const { client, context, capability } = params
  if (
    !context ||
    context.requestSignal?.aborted ||
    context.isCurrentProjection?.() === false ||
    client.supportsPersistentControlLeases?.(context.route) === false ||
    (context.isModelContentSynced && !context.isModelContentSynced())
  ) {
    return false
  }
  const method = FALLBACK_CAPABILITY_TO_LSP_METHOD[capability]
  if (context.canServeMethod) {
    if (!context.canServeMethod(method)) {
      return false
    }
  } else if (context.isShadowDocument && capability === 'documentSymbol') {
    return false
  }
  const scopedSessions = client.getSessionsForScope({
    route: context.route,
    filePath: context.filePath,
    skipProjectRootContainment: context.isShadowDocument,
    languageId: context.languageId
  })
  const snapshot = currentDocumentSnapshot(client, context)
  if (!snapshot) {
    // Mode B shadow siblings open lazily on first interactive LSP dispatch (and reopen after TTL close).
    if (
      context.opensDocumentOnDemand &&
      context.getLeaseGeneration?.() === undefined &&
      client.getOpenDocumentGeneration(context.route, context.documentUri) === undefined &&
      !isHostRecoveringForRoute(client, context.route)
    ) {
      return hasLiveLspCapabilityForDocument(
        scopedSessions,
        context.languageId,
        context.filePath,
        capability
      )
    }
    return false
  }
  if (context.opensDocumentOnDemand && context.isInitialOpenPending?.()) {
    return hasLiveLspCapabilityForDocument(
      scopedSessions,
      context.languageId,
      context.filePath,
      capability
    )
  }
  const sessions = scopedSessions.filter((session) =>
    snapshot.servers.some(
      (server) =>
        server.synced &&
        server.confirmedVersion === snapshot.targetVersion &&
        server.sessionKey === session.sessionKey &&
        (session.serviceGeneration ?? server.serviceGeneration) === server.serviceGeneration
    )
  )
  return hasLiveLspCapabilityForDocument(sessions, context.languageId, context.filePath, capability)
}

export function reconcileActiveSemanticTokenModelFlags(params: {
  client: LspRuntimeClient
  entries: readonly LspModelContextEntry[]
  models: readonly Monaco.editor.ITextModel[]
  resolveModelContext: (model: Monaco.editor.ITextModel) => LspModelContext | null
}): void {
  const { client, entries, models, resolveModelContext } = params
  const syncModelFlag = (modelUri: string, context: LspModelContext | null): void => {
    if (!context) {
      setLspSemanticTokensActiveForModel(modelUri, false)
      return
    }
    const scopedSessions = client.getSessionsForScope({
      route: context.route,
      filePath: context.filePath,
      skipProjectRootContainment: context.isShadowDocument,
      languageId: context.languageId
    })
    const scopedProfile = buildLanguageCapabilityProfile(
      scopedSessions,
      context.languageId,
      context.filePath
    )
    if (!scopedProfile.semanticTokens.full && !scopedProfile.semanticTokens.range) {
      setLspSemanticTokensActiveForModel(modelUri, false)
    }
  }

  const reconciled = new Set<string>()
  for (const entry of entries) {
    reconciled.add(entry.modelUri)
    syncModelFlag(entry.modelUri, entry.context)
  }
  for (const model of models) {
    const modelUri = model.uri.toString()
    if (!model.isDisposed() && !reconciled.has(modelUri)) {
      syncModelFlag(modelUri, resolveModelContext(model))
    }
  }
}
