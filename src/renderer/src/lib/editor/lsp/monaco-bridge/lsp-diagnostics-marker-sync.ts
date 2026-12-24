import type * as Monaco from 'monaco-editor'
import type { LspDiagnostic } from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  hostRouteKey,
  type LspDiagnosticsPushEvent,
  type LspDocumentSyncSnapshot,
  type LspRuntimeClient,
  type LspSessionStatusPushEvent
} from '../../../../runtime/lsp/lsp-runtime-client'
import type { HostRoute } from '../../../../runtime/rpc/targets/runtime-client-target'
import type { LspModelContext, LspModelContextRegistry } from './lsp-model-context-store'
import { isPlainRecord, normalizeLspUriForMatch } from './lsp-monaco-protocol-codec'
import { currentDocumentSnapshot, requestReadyLspDocument } from './lsp-ready-document-request'
import {
  convertLspDiagnosticToMarker,
  correlateMarkersWithRawDiagnostics,
  extractValidPulledDiagnostics,
  lspMarkerOwnerForServer
} from './lsp-diagnostic-marker-conversion'
import { hasLiveDiagnosticSession, LspPushDiagnosticsCache } from './lsp-push-diagnostics-cache'

export {
  convertLspDiagnosticToMarker,
  LSP_MARKER_OWNER_PREFIX,
  lspMarkerOwnerForServer,
  lspSeverityToMonacoMarkerSeverity,
  lspTagsToMonacoMarkerTags
} from './lsp-diagnostic-marker-conversion'

export class LspDiagnosticsMarkerSync {
  private readonly rawDiagnosticsByModel = new Map<string, Map<string, LspDiagnostic[]>>()
  private readonly pushCache = new LspPushDiagnosticsCache()
  private readonly pulls = new Map<string, AbortController>()
  private readonly unsubscribers: (() => void)[] = []

  constructor(
    private readonly options: {
      monaco: Pick<typeof Monaco, 'Uri' | 'editor'>
      client: LspRuntimeClient
      modelContexts: LspModelContextRegistry
      resolveOpenModelUri: (documentUri: string, context: LspModelContext) => Monaco.Uri
    }
  ) {
    this.unsubscribers.push(
      this.options.client.onDiagnostics((event, route) =>
        this.handleDiagnosticsEvent(event, route)
      ),
      this.options.client.onSessionStatus((event, route) =>
        this.handleSessionStatusEvent(event, route)
      )
    )
  }

  private docKey(route: HostRoute, documentUri: string): string {
    return `${hostRouteKey(route)}\0${normalizeLspUriForMatch(documentUri)}`
  }

  handleDiagnosticsEvent(event: LspDiagnosticsPushEvent, route: HostRoute): void {
    if (event.isShadowDocument) {
      return
    }
    const liveEntries = this.options.modelContexts
      .findEntriesByDocumentUri(event.documentUri, route)
      .filter((entry) => !entry.context.isShadowDocument)
    if (liveEntries.length === 0) {
      return
    }
    const snapshot = this.options.client.getDocumentSyncSnapshot(route, event.documentUri)
    if (
      !snapshot ||
      this.options.client.getOpenDocumentGeneration(route, event.documentUri) !==
        snapshot.leaseGeneration ||
      !this.pushCache.record(this.docKey(route, event.documentUri), event, snapshot, (server) =>
        liveEntries.some(({ modelUri, context }) => {
          const model = this.findModel(modelUri)
          return (
            !!model &&
            this.options.modelContexts.resolve(model) === context &&
            context.getLeaseGeneration?.() === snapshot.leaseGeneration &&
            context.getSyncedVersion?.() === snapshot.targetVersion &&
            !!currentDocumentSnapshot(this.options.client, context) &&
            hasLiveDiagnosticSession(this.options.client, context, event.serverId, server)
          )
        })
      ) ||
      snapshot.hostRecovering
    ) {
      return
    }
    for (const { modelUri, context } of liveEntries) {
      const model = this.findModel(modelUri)
      if (!model) {
        continue
      }
      this.hydrateModelFromCachedPushDiagnostics(model, context, event.serverId)
    }
  }

  hydrateModelFromCachedPushDiagnostics(
    model: Monaco.editor.ITextModel,
    context: LspModelContext,
    onlyServerId?: string
  ): void {
    if (model.isDisposed() || context.isShadowDocument) {
      return
    }
    const snapshot = currentDocumentSnapshot(this.options.client, context)
    if (!snapshot) {
      return
    }
    if (
      (context.getSyncedVersion?.() ?? model.getVersionId()) !== snapshot.targetVersion ||
      (context.isModelContentSynced && !context.isModelContentSynced())
    ) {
      return
    }
    const key = this.docKey(context.route, context.documentUri)
    for (const [serverId, entry] of this.pushCache.confirmed(key, snapshot, onlyServerId)) {
      if (hasLiveDiagnosticSession(this.options.client, context, serverId, entry)) {
        this.applyDiagnosticsToModel(model, context, serverId, entry.diagnostics)
      }
    }
  }

  pruneCachedPushDiagnostics(snapshot: LspDocumentSyncSnapshot): void {
    this.pushCache.prune(this.docKey(snapshot.route, snapshot.documentUri), snapshot)
  }

  clearCachedPushDiagnostics(route: HostRoute, documentUri: string): void {
    this.pushCache.deleteDocument(this.docKey(route, documentUri))
  }

  clearModelServer(modelUri: string, context: LspModelContext, serverId: string): void {
    this.rawDiagnosticsByModel.get(modelUri)?.delete(serverId)
    this.pushCache.deleteServerFromDocument(
      this.docKey(context.route, context.documentUri),
      serverId
    )
    this.pulls.get(`${modelUri}\0${serverId}`)?.abort()
    const model = this.findModel(modelUri)
    if (model) {
      this.options.monaco.editor.setModelMarkers(model, lspMarkerOwnerForServer(serverId), [])
    }
  }

  applyDiagnosticsToModel(
    model: Monaco.editor.ITextModel,
    context: LspModelContext,
    serverId: string,
    diagnostics: readonly LspDiagnostic[]
  ): void {
    if (model.isDisposed() || context.isShadowDocument) {
      return
    }
    const modelUri = model.uri.toString()
    const perServer = this.rawDiagnosticsByModel.get(modelUri) ?? new Map<string, LspDiagnostic[]>()
    this.rawDiagnosticsByModel.set(modelUri, perServer)
    perServer.set(serverId, [...diagnostics])

    const markers: Monaco.editor.IMarkerData[] = []
    for (const diagnostic of diagnostics) {
      const marker = convertLspDiagnosticToMarker(
        this.options.monaco,
        diagnostic,
        context,
        this.options.resolveOpenModelUri
      )
      if (marker) {
        markers.push(marker)
      }
    }
    this.options.monaco.editor.setModelMarkers(model, lspMarkerOwnerForServer(serverId), markers)
  }

  async pullDiagnosticsForModel(
    model: Monaco.editor.ITextModel,
    context: LspModelContext,
    options: { serverId: string; identifier?: string; token?: Monaco.CancellationToken }
  ): Promise<void> {
    if (model.isDisposed() || context.isShadowDocument) {
      return
    }
    const modelUri = model.uri.toString()
    const versionBefore = model.getVersionId()
    const key = `${modelUri}\0${options.serverId}`
    this.pulls.get(key)?.abort()
    const controller = new AbortController()
    this.pulls.set(key, controller)
    try {
      const response = await requestReadyLspDocument(
        this.options.client,
        context,
        'textDocument/diagnostic',
        {
          textDocument: { uri: context.documentUri },
          ...(options.identifier ? { identifier: options.identifier } : {})
        },
        {
          serverId: options.serverId,
          token: options.token,
          signal: controller.signal,
          isCurrent: () =>
            !model.isDisposed() &&
            model.getVersionId() === versionBefore &&
            this.options.modelContexts.resolve(model) === context
        }
      )
      if (response.status !== 'ok') {
        return
      }
      for (const item of response.responses) {
        if (!item.isCurrent() || !isPlainRecord(item.result)) {
          continue
        }
        if (item.result.kind === 'full' && Array.isArray(item.result.items)) {
          this.applyDiagnosticsToModel(
            model,
            context,
            item.serverId,
            extractValidPulledDiagnostics(item.result.items)
          )
        }
      }
    } finally {
      if (this.pulls.get(key) === controller) {
        this.pulls.delete(key)
      }
    }
  }

  getCorrelatedDiagnostics(
    model: Monaco.editor.ITextModel,
    context: LspModelContext,
    markers: readonly Monaco.editor.IMarkerData[]
  ): LspDiagnostic[] {
    const perServer = this.rawDiagnosticsByModel.get(model.uri.toString())
    return perServer && markers.length > 0
      ? correlateMarkersWithRawDiagnostics(perServer, context, markers)
      : []
  }

  clearModelMarkers(modelUri: string): void {
    const perServer = this.rawDiagnosticsByModel.get(modelUri)
    this.rawDiagnosticsByModel.delete(modelUri)
    for (const [key, controller] of this.pulls) {
      if (key.startsWith(`${modelUri}\0`)) {
        controller.abort()
        this.pulls.delete(key)
      }
    }
    const model = perServer && this.findModel(modelUri)
    if (model && perServer) {
      for (const serverId of perServer.keys()) {
        this.options.monaco.editor.setModelMarkers(model, lspMarkerOwnerForServer(serverId), [])
      }
    }
  }

  dispose(): void {
    for (const unsub of this.unsubscribers) {
      unsub()
    }
    this.unsubscribers.length = 0
    for (const controller of this.pulls.values()) {
      controller.abort()
    }
    this.pulls.clear()
    for (const modelUri of Array.from(this.rawDiagnosticsByModel.keys())) {
      this.clearModelMarkers(modelUri)
    }
    this.pushCache.clear()
  }

  private handleSessionStatusEvent(event: LspSessionStatusPushEvent, route: HostRoute): void {
    if (event.session.state !== 'stopped') {
      return
    }
    const normalizedRoot = normalizeLspUriForMatch(event.session.projectRoot)
    const prefix = normalizedRoot.endsWith('/') ? normalizedRoot : `${normalizedRoot}/`
    for (const { modelUri, context } of this.options.modelContexts.getAllEntries()) {
      if (hostRouteKey(context.route) !== hostRouteKey(route)) {
        continue
      }
      const normalizedFile = normalizeLspUriForMatch(context.filePath)
      if (normalizedFile === normalizedRoot || normalizedFile.startsWith(prefix)) {
        this.clearModelServer(modelUri, context, event.session.serverId)
      }
    }
  }

  private findModel(modelUri: string): Monaco.editor.ITextModel | null {
    const model = this.options.monaco.editor.getModel(this.options.monaco.Uri.parse(modelUri))
    return model && !model.isDisposed() ? model : null
  }
}
