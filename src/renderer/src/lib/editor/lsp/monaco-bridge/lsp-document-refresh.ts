import type * as Monaco from 'monaco-editor'
import { getRecordedRuntimeEnvironmentRuntimeId } from '@/store/slices/runtime-status/runtime-status-connection-generation'
import {
  isHostIdentityContinued,
  isHostIdentityFenceCurrent,
  type HostIdentityFence
} from '../../../../runtime/rpc/environment-revisions/host-identity-fence'
import {
  hostRouteKey,
  type LspDocumentServerSyncState,
  type LspDocumentSyncChangeEvent,
  type LspRefreshPushEvent
} from '../../../../runtime/lsp/lsp-runtime-client'
import { buildLanguageCapabilityProfile } from './lsp-capability-matcher'
import {
  setLspSemanticTokensActiveForModel,
  type LspModelContext,
  type LspModelContextEntry
} from './lsp-model-context-store'
import { currentDocumentSnapshot } from './lsp-ready-document-request'
import type { MonacoLspCapabilityRegistry } from './monaco-lsp-capability-registry'
import {
  clearModelSymbols,
  invalidateInlayHints,
  refreshTargetEditors,
  scheduleInlayHints
} from './monaco-lsp-refresh-compat'

type EditorRefresh = { inlay: boolean; highlights: boolean; semantic: boolean }
type LastRefresh = {
  signature: string
  version: number
  fence: HostIdentityFence
  server: LspDocumentServerSyncState
  runtimeId?: string
}

function visualRuntimeId({ target }: LspModelContext['route']): string | undefined {
  return target.kind === 'environment'
    ? getRecordedRuntimeEnvironmentRuntimeId(target.environmentId)
    : undefined
}

export class LspDocumentRefresh {
  private readonly previous = new WeakMap<LspModelContext, Map<string, LastRefresh>>()
  private readonly pending = new Map<string, LspModelContext>()
  private readonly invalidated = new Set<string>()

  constructor(
    private readonly registry: MonacoLspCapabilityRegistry,
    private readonly refreshInlay: () => void
  ) {}

  onSync(event: LspDocumentSyncChangeEvent): void {
    const { modelContexts, diagnosticsSync, allowanceCache } = this.registry
    const { route, documentUri, reason } = event
    if (reason === 'host-invalidated') {
      allowanceCache.invalidateRoute(route)
    }
    if (event.snapshot && (reason === 'version-changed' || reason === 'lease-opened')) {
      diagnosticsSync.pruneCachedPushDiagnostics(event.snapshot)
    }
    if (reason === 'version-changed') {
      return
    }
    const entries = documentUri
      ? modelContexts.findRefreshEntries(route, documentUri)
      : modelContexts
          .getAllEntries()
          .filter(({ context }) => hostRouteKey(context.route) === hostRouteKey(route))
    for (const entry of entries) {
      const { context, modelUri } = entry
      if (
        event.leaseGeneration !== undefined &&
        context.getLeaseGeneration &&
        context.getLeaseGeneration() !== event.leaseGeneration
      ) {
        continue
      }
      let replaced = false
      if (reason === 'host-reconnected') {
        const current = event.snapshot
        const runtimeId = visualRuntimeId(route)
        replaced = Array.from(this.previous.get(context) ?? []).some(([key, last]) => {
          const server = current?.servers.find((candidate) => candidate.sessionKey === key)
          if (
            !current ||
            !isHostIdentityFenceCurrent(current.fence) ||
            !isHostIdentityContinued(last.fence) ||
            !server ||
            server.serverId !== last.server.serverId ||
            (server.state !== 'indexing' && server.state !== 'ready') ||
            server.serviceGeneration !== last.server.serviceGeneration ||
            server.restartCount !== last.server.restartCount
          ) {
            return true
          }
          if (last.runtimeId && runtimeId) {
            return last.runtimeId !== runtimeId || server.serviceGeneration <= 0
          }
          return !server.documentStamp || last.server.documentStamp !== server.documentStamp
        })
        this.previous.delete(context)
      }
      if (reason === 'lease-opened') {
        if (!context.isShadowDocument) {
          diagnosticsSync.clearModelMarkers(modelUri)
        }
        continue
      }
      const invalid = replaced || reason === 'server-invalidated' || reason === 'host-invalidated'
      if (invalid || reason === 'host-recovering' || reason === 'lease-closed') {
        if (reason !== 'host-recovering') {
          this.previous.delete(context)
        }
        if (invalid) {
          const { monaco } = this.registry
          const model = monaco.editor.getModel(monaco.Uri.parse(modelUri))
          if (model && !model.isDisposed()) {
            clearModelSymbols(monaco.editor.getEditors(), model, true)
          }
        }
        modelContexts.invalidateRequests(modelUri, reason === 'host-invalidated')
        if (reason === 'server-invalidated') {
          for (const serverId of event.changedServerIds) {
            diagnosticsSync.clearModelServer(modelUri, context, serverId)
          }
        } else {
          if (!replaced) {
            diagnosticsSync.clearCachedPushDiagnostics(route, context.documentUri)
          }
          diagnosticsSync.clearModelMarkers(modelUri)
        }
        setLspSemanticTokensActiveForModel(modelUri, false)
        if (!invalid) {
          continue
        }
        this.invalidated.add(modelUri)
      }
      this.schedule(entry)
    }
  }

  onRefresh(event: LspRefreshPushEvent, route: LspModelContext['route']): void {
    const { monaco, client, modelContexts, diagnosticsSync } = this.registry
    if (event.target === 'semanticTokens') {
      this.registry.refreshSemanticTokens()
      return
    }
    const editors = event.target === 'inlayHint' ? monaco.editor.getEditors() : []
    let needsEvent = event.target === 'inlayHint' && !editors.length
    for (const entry of modelContexts.getAllEntries()) {
      if (hostRouteKey(entry.context.route) !== hostRouteKey(route)) {
        continue
      }
      const model = monaco.editor.getModel(monaco.Uri.parse(entry.modelUri))
      if (!model || model.isDisposed()) {
        continue
      }
      const context = modelContexts.resolve(model)
      const snapshot = context && currentDocumentSnapshot(client, context)
      if (
        !context ||
        !snapshot?.servers.some((server) => server.sessionKey === event.sessionKey && server.synced)
      ) {
        continue
      }
      if (
        event.target === 'inlayHint' &&
        context.canServeMethod?.('textDocument/inlayHint') !== false
      ) {
        for (const editor of editors) {
          if (editor.getModel() === model) {
            needsEvent = !scheduleInlayHints(editor) || needsEvent
          }
        }
      } else if (event.target === 'diagnostic' && !context.isShadowDocument) {
        const sessions = client.getSessionsForScope({
          route,
          filePath: context.filePath,
          languageId: context.languageId
        })
        const profile = buildLanguageCapabilityProfile(
          sessions.filter((session) => session.sessionKey === event.sessionKey),
          context.languageId,
          context.filePath
        )
        if (profile.diagnosticPull.enabled) {
          void diagnosticsSync.pullDiagnosticsForModel(model, context, {
            serverId: event.serverId,
            identifier: profile.diagnosticPull.identifier
          })
        }
      }
    }
    if (needsEvent) {
      this.refreshInlay()
    }
  }

  schedule({ context, modelUri }: LspModelContextEntry): void {
    if (this.pending.size === 0) {
      queueMicrotask(() => this.flush())
    }
    this.pending.set(modelUri, context)
  }

  private flush(): void {
    const { client, monaco, diagnosticsSync } = this.registry
    const models = new Map<Monaco.editor.ITextModel, EditorRefresh>()
    const batch = [...this.pending]
    this.pending.clear()
    for (const [modelUri, registered] of batch) {
      const invalidated = this.invalidated.delete(modelUri)
      if (!this.registry.modelContexts.isRegistered(modelUri, registered)) {
        continue
      }
      const model = monaco.editor.getModel(monaco.Uri.parse(modelUri))
      if (!model || model.isDisposed()) {
        continue
      }
      if (invalidated) {
        invalidateInlayHints(monaco.editor.getEditors(), model)
        models.set(model, { semantic: true, inlay: true, highlights: false })
      }
      const context = this.registry.resolveModelLspContext(model)
      const snapshot = context && currentDocumentSnapshot(client, context)
      if (!context || !snapshot) {
        continue
      }
      const previous = this.previous.get(registered) ?? new Map<string, LastRefresh>()
      this.previous.set(registered, previous)
      const sessions = client.getSessionsForScope({
        route: context.route,
        filePath: context.filePath,
        skipProjectRootContainment: context.isShadowDocument,
        languageId: context.languageId
      })
      const refresh = models.get(model) ?? { semantic: false, highlights: false, inlay: false }
      for (const server of snapshot.servers) {
        if (!server.synced || server.confirmedVersion !== snapshot.targetVersion) {
          continue
        }
        const session = sessions.find(
          (item) =>
            item.sessionKey === server.sessionKey &&
            (item.state === 'ready' || item.state === 'indexing') &&
            (item.serviceGeneration ?? server.serviceGeneration) === server.serviceGeneration
        )
        if (!session) {
          continue
        }
        const { languageId, filePath } = context
        const profile = buildLanguageCapabilityProfile([session], languageId, filePath)
        const signature = JSON.stringify([
          snapshot.leaseGeneration,
          server.serviceGeneration,
          server.restartCount,
          session.state,
          profile.semanticTokens,
          profile.inlayHint,
          profile.documentHighlight,
          profile.diagnosticPull
        ])
        const last = previous.get(server.sessionKey)
        const edge = last?.signature !== signature
        if (!edge && last?.version === snapshot.targetVersion) {
          continue
        }
        previous.set(server.sessionKey, {
          signature,
          version: snapshot.targetVersion,
          fence: snapshot.fence,
          server,
          runtimeId: visualRuntimeId(context.route)
        })
        if (!context.isShadowDocument) {
          diagnosticsSync.hydrateModelFromCachedPushDiagnostics(model, context, server.serverId)
          if (profile.diagnosticPull.enabled) {
            void diagnosticsSync.pullDiagnosticsForModel(model, context, {
              serverId: server.serverId,
              identifier: profile.diagnosticPull.identifier
            })
          }
        }
        if (edge) {
          refresh.semantic ||= profile.semanticTokens.full || profile.semanticTokens.range
          refresh.inlay ||=
            profile.inlayHint.enabled &&
            context.canServeMethod?.('textDocument/inlayHint') !== false
          refresh.highlights ||=
            profile.documentHighlight &&
            context.canServeMethod?.('textDocument/documentHighlight') !== false
        }
      }
      if (refresh.inlay || refresh.highlights || refresh.semantic) {
        models.set(model, refresh)
      }
    }
    if (!models.size) {
      return
    }
    if ([...models.values()].some((refresh) => refresh.semantic)) {
      this.registry.refreshSemanticTokens()
    }
    refreshTargetEditors(this.registry, models, this.refreshInlay)
  }
}
