import type * as Monaco from 'monaco-editor'
import {
  getLspRuntimeClient,
  type LspRuntimeClient
} from '../../../../runtime/lsp/lsp-runtime-client'
import {
  defaultResolveOpenModelUri,
  type LspAdapterRuntimeDeps
} from './lsp-adapter-request-dispatch'
import {
  buildLanguageCapabilityProfile,
  type LspTreeSitterFallbackCapability
} from './lsp-capability-matcher'
import {
  hasReadyLspFallbackCapability,
  reconcileActiveSemanticTokenModelFlags
} from './lsp-model-capability-guard'
import { LspDiagnosticsMarkerSync } from './lsp-diagnostics-marker-sync'
import { LspDocumentRefresh } from './lsp-document-refresh'
import {
  createLspVoidRefreshEmitter,
  getLspExternalDefinitionAllowanceCache,
  LspModelContextRegistry,
  setLspSemanticTokensActiveForModel,
  type LspExternalDefinitionAllowanceCache,
  type LspModelContext,
  type LspModelContextResolver,
  type LspWorkspaceEditApplier
} from './lsp-model-context-store'
import {
  collectActiveLspLanguageTargets,
  syncLanguageCapabilityProviders,
  type ProviderRegistrationSlot
} from './lsp-provider-registration-sync'
import { installMonacoCustomBulkEditInterceptor } from '../workbench/monaco-custom-bulk-edit-interceptor'
import { createOrcaWorkspaceBulkEditApplier } from '../workbench/orca-workspace-bulk-edit-service'

export type { LspTreeSitterFallbackCapability }

export type MonacoLspBridgeApi = Pick<
  typeof Monaco,
  'Uri' | 'languages' | 'editor' | 'MarkerSeverity' | 'MarkerTag'
>

export type MonacoLspCapabilityRegistryOptions = {
  monaco?: MonacoLspBridgeApi
  client?: LspRuntimeClient
  allowanceCache?: LspExternalDefinitionAllowanceCache
  workspaceEditApplier?: LspWorkspaceEditApplier | null
}

let defaultMonacoApi: MonacoLspBridgeApi | null = null

export function setDefaultMonacoLspBridgeApi(monacoApi: MonacoLspBridgeApi): void {
  defaultMonacoApi = monacoApi
  installMonacoCustomBulkEditInterceptor(monacoApi)
}

export class MonacoLspCapabilityRegistry {
  readonly monaco: MonacoLspBridgeApi
  readonly client: LspRuntimeClient
  readonly allowanceCache: LspExternalDefinitionAllowanceCache
  readonly modelContexts = new LspModelContextRegistry()
  readonly diagnosticsSync: LspDiagnosticsMarkerSync
  readonly onCodeLensRefresh: Monaco.IEvent<void>

  private workspaceEditApplier: LspWorkspaceEditApplier | null
  private readonly registrations = new Map<string, ProviderRegistrationSlot>()
  private readonly semanticCapableSessionKeys = new Set<string>()
  private readonly semanticTokensRefresh = createLspVoidRefreshEmitter()
  private readonly inlayHintRefresh = createLspVoidRefreshEmitter()
  private readonly codeLensRefresh = createLspVoidRefreshEmitter()
  private readonly documentRefresh = new LspDocumentRefresh(this, () =>
    this.inlayHintRefresh.fire()
  )
  private readonly unsubscribers: (() => void)[] = []
  private disposed = false

  constructor(options: MonacoLspCapabilityRegistryOptions = {}) {
    const resolvedMonaco = options.monaco ?? defaultMonacoApi
    if (!resolvedMonaco) {
      throw new Error(
        'MonacoLspCapabilityRegistry requires a Monaco API instance or setDefaultMonacoLspBridgeApi()'
      )
    }
    this.monaco = resolvedMonaco
    installMonacoCustomBulkEditInterceptor(this.monaco)
    this.client = options.client ?? getLspRuntimeClient()
    this.allowanceCache = options.allowanceCache ?? getLspExternalDefinitionAllowanceCache()
    this.workspaceEditApplier =
      options.workspaceEditApplier !== undefined
        ? options.workspaceEditApplier
        : createOrcaWorkspaceBulkEditApplier({ registry: this })
    this.onCodeLensRefresh = this.codeLensRefresh.event

    this.diagnosticsSync = new LspDiagnosticsMarkerSync({
      monaco: this.monaco,
      client: this.client,
      modelContexts: this.modelContexts,
      resolveOpenModelUri: this.resolveOpenModelUri
    })

    this.unsubscribers.push(
      this.client.subscribeSessions(() => {
        this.reconcileCapabilities()
        for (const entry of this.modelContexts.getAllEntries()) {
          this.documentRefresh.schedule(entry)
        }
      }),
      this.client.onDocumentSyncChange((event) => this.documentRefresh.onSync(event)),
      this.client.onRefresh((event, route) => {
        if (event.target === 'codeLens') {
          this.codeLensRefresh.fire()
        } else {
          this.documentRefresh.onRefresh(event, route)
        }
      }),
      this.modelContexts.subscribe(() => this.reconcileCapabilities())
    )
    this.reconcileCapabilities()
  }

  registerModelContext(modelUri: string, context: LspModelContext): () => void {
    const unregister = this.modelContexts.registerModelContext(modelUri, context)
    this.documentRefresh.schedule({ modelUri, context })
    return () => {
      const replaced = context.requestSignal?.aborted
      unregister()
      if (replaced) {
        return
      }
      this.diagnosticsSync.clearModelMarkers(modelUri)
      setLspSemanticTokensActiveForModel(modelUri, false)
    }
  }

  registerModelContextResolver(resolver: LspModelContextResolver): () => void {
    return this.modelContexts.registerResolver(resolver)
  }

  resolveModelLspContext(model: Monaco.editor.ITextModel): LspModelContext | null {
    return this.modelContexts.resolve(model)
  }

  hasReadyCapabilityForModel(
    model: Monaco.editor.ITextModel,
    capability: LspTreeSitterFallbackCapability
  ): boolean {
    return hasReadyLspFallbackCapability({
      client: this.client,
      context: this.disposed ? null : this.resolveModelLspContext(model),
      capability
    })
  }

  setWorkspaceEditApplier(applier: LspWorkspaceEditApplier | null): void {
    this.workspaceEditApplier = applier
  }

  getWorkspaceEditApplier(): LspWorkspaceEditApplier | null {
    return this.workspaceEditApplier
  }

  refreshSemanticTokens(): void {
    if (!this.disposed) {
      this.semanticTokensRefresh.fire()
    }
  }

  reconcileCapabilities(): void {
    if (this.disposed) {
      return
    }
    const sessions = this.client.getSessionsForScope()
    const allEntries = this.modelContexts.getAllEntries()
    const { activeLspLanguages, nextSemanticCapableKeys, shouldRefreshSemanticTokens } =
      collectActiveLspLanguageTargets({
        sessions,
        modelContexts: this.modelContexts,
        registrations: this.registrations,
        previousSemanticCapableSessionKeys: this.semanticCapableSessionKeys
      })

    const desiredKeys = new Set<string>()
    const deps = this.createAdapterDeps()

    for (const [lspLanguageId, filePaths] of activeLspLanguages) {
      const profile = buildLanguageCapabilityProfile(sessions, lspLanguageId, filePaths)
      const targetLanguages = this.modelContexts.getMonacoLanguageIdsForLspLanguage(lspLanguageId)
      for (const monacoLanguageId of targetLanguages) {
        syncLanguageCapabilityProviders({
          languageId: monacoLanguageId,
          profile,
          deps,
          registrations: this.registrations,
          desiredKeys,
          onInlayHintRefresh: this.inlayHintRefresh.event,
          onSemanticTokensRefresh: this.semanticTokensRefresh.event,
          getCorrelatedDiagnostics: (model, context, markers) =>
            this.diagnosticsSync.getCorrelatedDiagnostics(model, context, markers)
        })
      }
    }

    for (const [key, registration] of Array.from(this.registrations.entries())) {
      if (!desiredKeys.has(key)) {
        registration.disposable.dispose()
        this.registrations.delete(key)
      }
    }

    reconcileActiveSemanticTokenModelFlags({
      client: this.client,
      entries: allEntries,
      models: this.monaco.editor.getModels(),
      resolveModelContext: (model) => this.resolveModelLspContext(model)
    })

    this.semanticCapableSessionKeys.clear()
    for (const key of nextSemanticCapableKeys) {
      this.semanticCapableSessionKeys.add(key)
    }
    if (shouldRefreshSemanticTokens) {
      this.refreshSemanticTokens()
    }
  }

  dispose(): void {
    if (this.disposed) {
      return
    }
    this.disposed = true
    for (const unsub of this.unsubscribers) {
      unsub()
    }
    this.unsubscribers.length = 0
    for (const registration of this.registrations.values()) {
      registration.disposable.dispose()
    }
    this.registrations.clear()
    this.semanticCapableSessionKeys.clear()
    this.diagnosticsSync.dispose()
    this.semanticTokensRefresh.clear()
    this.inlayHintRefresh.clear()
    this.codeLensRefresh.clear()
    for (const entry of this.modelContexts.getAllEntries()) {
      setLspSemanticTokensActiveForModel(entry.modelUri, false)
    }
    this.modelContexts.clear()
  }

  private readonly resolveOpenModelUri = (
    documentUri: string,
    context: LspModelContext
  ): Monaco.Uri =>
    defaultResolveOpenModelUri(
      this.monaco,
      (uri, route) => this.modelContexts.findEntriesByDocumentUri(uri, route)[0]?.modelUri ?? null,
      documentUri,
      context
    )

  private createAdapterDeps(): LspAdapterRuntimeDeps {
    return {
      monaco: this.monaco,
      client: this.client,
      allowanceCache: this.allowanceCache,
      resolveModelContext: (model) => this.resolveModelLspContext(model),
      resolveOpenModelUri: this.resolveOpenModelUri,
      getWorkspaceEditApplier: () => this.workspaceEditApplier
    }
  }
}

let sharedRegistry: MonacoLspCapabilityRegistry | null = null

export function getMonacoLspCapabilityRegistry(): MonacoLspCapabilityRegistry {
  sharedRegistry ??= new MonacoLspCapabilityRegistry()
  return sharedRegistry
}

export function hasActiveLspCapabilityForModel(
  model: Monaco.editor.ITextModel,
  capability: LspTreeSitterFallbackCapability
): boolean {
  return sharedRegistry?.hasReadyCapabilityForModel(model, capability) ?? false
}

export function setMonacoLspCapabilityRegistryForTesting(
  registry: MonacoLspCapabilityRegistry | null
): void {
  sharedRegistry?.dispose()
  sharedRegistry = registry
}

export function resetMonacoLspCapabilityRegistryForTesting(): void {
  sharedRegistry?.dispose()
  sharedRegistry = null
}
