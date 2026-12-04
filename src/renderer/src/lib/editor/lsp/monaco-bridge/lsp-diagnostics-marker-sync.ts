import type * as Monaco from 'monaco-editor'
import type { LspDiagnostic } from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type {
  LspDiagnosticsPushEvent,
  LspRuntimeClient,
  LspSessionStatusPushEvent
} from '../../../../runtime/lsp/lsp-runtime-client'
import type { HostRoute } from '../../../../runtime/rpc/targets/runtime-client-target'
import type { LspModelContext, LspModelContextRegistry } from './lsp-model-context-store'
import {
  isIgnorableLspError,
  isPlainRecord,
  isValidLspRange,
  normalizeLspUriForMatch
} from './lsp-monaco-protocol-codec'
import {
  convertLspDiagnosticToMarker,
  lspMarkerOwnerForServer,
  markerMatchesDiagnostic
} from './lsp-diagnostic-marker-conversion'

export {
  convertLspDiagnosticToMarker,
  LSP_MARKER_OWNER_PREFIX,
  lspMarkerOwnerForServer,
  lspSeverityToMonacoMarkerSeverity,
  lspTagsToMonacoMarkerTags
} from './lsp-diagnostic-marker-conversion'

export class LspDiagnosticsMarkerSync {
  private readonly rawDiagnosticsByModel = new Map<string, Map<string, LspDiagnostic[]>>()
  private readonly pullResultIdByModelServer = new Map<string, string>()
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
      this.options.client.onSessionStatus((event) => this.handleSessionStatusEvent(event))
    )
  }

  handleDiagnosticsEvent(event: LspDiagnosticsPushEvent, route: HostRoute): void {
    if (event.isShadowDocument) {
      return
    }
    const entries = this.options.modelContexts.findEntriesByDocumentUri(event.documentUri, route)
    for (const { modelUri, context } of entries) {
      if (context.isShadowDocument) {
        continue
      }
      const model = this.findModel(modelUri)
      if (!model) {
        continue
      }
      if (event.version !== undefined && event.version !== model.getVersionId()) {
        continue
      }
      this.applyDiagnosticsToModel(model, context, event.serverId, event.diagnostics)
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
    let perServer = this.rawDiagnosticsByModel.get(modelUri)
    if (!perServer) {
      perServer = new Map()
      this.rawDiagnosticsByModel.set(modelUri, perServer)
    }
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
    options?: { identifier?: string; token?: Monaco.CancellationToken }
  ): Promise<void> {
    if (model.isDisposed() || context.isShadowDocument) {
      return
    }
    const modelUri = model.uri.toString()
    const versionBefore = model.getVersionId()
    const prevIdKey = `${modelUri}\0*`
    const previousResultId = this.pullResultIdByModelServer.get(prevIdKey)
    try {
      const response = await this.options.client.request(
        context.route,
        {
          ...(context.worktree ? { worktree: context.worktree } : {}),
          ...(context.folderPath ? { folderPath: context.folderPath } : {}),
          filePath: context.filePath,
          languageId: context.languageId,
          documentUri: context.documentUri,
          method: 'textDocument/diagnostic',
          lspParams: {
            textDocument: { uri: context.documentUri },
            ...(options?.identifier ? { identifier: options.identifier } : {}),
            ...(previousResultId ? { previousResultId } : {})
          }
        },
        options?.token ? { token: options.token } : undefined
      )
      if (model.isDisposed() || model.getVersionId() !== versionBefore) {
        return
      }
      for (const item of response.responses) {
        if (
          (item.error && isIgnorableLspError(item.error)) ||
          item.error ||
          !isPlainRecord(item.result)
        ) {
          continue
        }
        if (typeof item.result.resultId === 'string') {
          this.pullResultIdByModelServer.set(`${modelUri}\0${item.serverId}`, item.result.resultId)
          this.pullResultIdByModelServer.set(prevIdKey, item.result.resultId)
        }
        if (item.result.kind === 'full' && Array.isArray(item.result.items)) {
          const valid = item.result.items.filter(
            (entry): entry is LspDiagnostic =>
              isPlainRecord(entry) &&
              typeof entry.message === 'string' &&
              isValidLspRange(entry.range)
          )
          this.applyDiagnosticsToModel(model, context, item.serverId, valid)
        }
      }
    } catch {
      // Best-effort pull diagnostics: ignore cancellations and transient transport errors.
    }
  }

  getCorrelatedDiagnostics(
    model: Monaco.editor.ITextModel,
    context: LspModelContext,
    markers: readonly Monaco.editor.IMarkerData[]
  ): LspDiagnostic[] {
    const perServer = this.rawDiagnosticsByModel.get(model.uri.toString())
    if (!perServer || markers.length === 0) {
      return []
    }
    const matched: LspDiagnostic[] = []
    for (const marker of markers) {
      for (const diagnostics of perServer.values()) {
        const hit = diagnostics.find((diag) => markerMatchesDiagnostic(marker, diag, context))
        if (hit) {
          matched.push(hit)
          break
        }
      }
    }
    return matched
  }

  clearModelMarkers(modelUri: string): void {
    const perServer = this.rawDiagnosticsByModel.get(modelUri)
    this.rawDiagnosticsByModel.delete(modelUri)
    for (const key of Array.from(this.pullResultIdByModelServer.keys())) {
      if (key.startsWith(`${modelUri}\0`)) {
        this.pullResultIdByModelServer.delete(key)
      }
    }
    const model = this.findModel(modelUri)
    if (!model || !perServer) {
      return
    }
    for (const serverId of perServer.keys()) {
      this.options.monaco.editor.setModelMarkers(model, lspMarkerOwnerForServer(serverId), [])
    }
  }

  clearServerMarkers(serverId: string): void {
    const owner = lspMarkerOwnerForServer(serverId)
    for (const [modelUri, perServer] of this.rawDiagnosticsByModel) {
      if (!perServer.delete(serverId)) {
        continue
      }
      this.pullResultIdByModelServer.delete(`${modelUri}\0${serverId}`)
      const model = this.findModel(modelUri)
      if (model) {
        this.options.monaco.editor.setModelMarkers(model, owner, [])
      }
      if (perServer.size === 0) {
        this.rawDiagnosticsByModel.delete(modelUri)
      }
    }
  }

  dispose(): void {
    for (const unsub of this.unsubscribers) {
      unsub()
    }
    this.unsubscribers.length = 0
    for (const modelUri of Array.from(this.rawDiagnosticsByModel.keys())) {
      this.clearModelMarkers(modelUri)
    }
  }

  private handleSessionStatusEvent(event: LspSessionStatusPushEvent): void {
    if (event.session.state !== 'stopped') {
      return
    }
    const owner = lspMarkerOwnerForServer(event.session.serverId)
    const normalizedRoot = normalizeLspUriForMatch(event.session.projectRoot)
    const prefix = normalizedRoot.endsWith('/') ? normalizedRoot : `${normalizedRoot}/`
    for (const { modelUri, context } of this.options.modelContexts.getAllEntries()) {
      const normalizedFile = normalizeLspUriForMatch(context.filePath)
      if (normalizedFile === normalizedRoot || normalizedFile.startsWith(prefix)) {
        this.rawDiagnosticsByModel.get(modelUri)?.delete(event.session.serverId)
        this.pullResultIdByModelServer.delete(`${modelUri}\0${event.session.serverId}`)
        const model = this.findModel(modelUri)
        if (model) {
          this.options.monaco.editor.setModelMarkers(model, owner, [])
        }
      }
    }
  }

  private findModel(modelUri: string): Monaco.editor.ITextModel | null {
    const model = this.options.monaco.editor.getModel(this.options.monaco.Uri.parse(modelUri))
    return model && !model.isDisposed() ? model : null
  }
}
