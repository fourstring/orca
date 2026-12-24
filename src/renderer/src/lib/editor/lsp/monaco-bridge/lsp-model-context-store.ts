import type * as Monaco from 'monaco-editor'
import type {
  LspPosition,
  LspRange,
  LspWorkspaceEdit
} from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { HostRoute } from '../../../../runtime/rpc/targets/runtime-client-target'
import { hostRouteKey, makeTrackedLspDocumentKey } from '../../../../runtime/lsp/lsp-runtime-client'
import { isManagedDiffModelUri } from '../../../../../../shared/lsp/uri-mapping/lsp-document-uri-codec'
import { normalizeLspUriForMatch } from './lsp-monaco-protocol-codec'

export {
  getLspExternalDefinitionAllowanceCache,
  LspExternalDefinitionAllowanceCache,
  resetLspExternalDefinitionAllowanceCacheForTesting
} from './lsp-external-definition-allowance-cache'

export type LspModelContext = {
  route: HostRoute
  worktree?: string
  worktreeId?: string
  folderPath?: string
  fileId?: string
  filePath: string
  languageId: string
  monacoLanguageId?: string
  modelUri?: string
  documentUri: string
  isShadowDocument?: boolean
  /** True when the projection opens its LSP document lazily inside `beforeDispatchRequest`. */
  opensDocumentOnDemand?: boolean
  /** True while an on-demand projection's initial open sync is still in flight. */
  isInitialOpenPending?: () => boolean
  /** Shared version lookup for H2 Mode A multi-view document sync arbitration. */
  getSyncedVersion?: () => number
  getLeaseGeneration?: () => number | undefined
  requestSignal?: AbortSignal
  liveProjectionUri?: string
  isCurrentProjection?: () => boolean
  /** Verifies that an attached Mode A model's text matches the server-synced document text. */
  isModelContentSynced?: () => boolean
  /** Synchronous check of whether this projection admits the given LSP method right now. */
  canServeMethod?: (method: string) => boolean
  /** Pre-request lifecycle hook for H2 Mode B on-demand shadow sibling sync & TTL gating. */
  beforeDispatchRequest?: (
    method: string,
    token: Monaco.CancellationToken
  ) => Promise<boolean> | boolean
  /** Optional coordinate projections for H2 Mode B hunk-mapped diff models. */
  mapPositionToLsp?: (position: Monaco.IPosition) => LspPosition | null
  mapRangeToLsp?: (range: Monaco.IRange) => LspRange | null
  mapRangeFromLsp?: (range: LspRange) => Monaco.IRange | null
  /** Optional target URI remapper for navigation results pointing at open Orca models. */
  resolveTargetUri?: (lspUri: string) => Monaco.Uri | null
}

export type LspModelContextResolver = (model: Monaco.editor.ITextModel) => LspModelContext | null

export type LspWorkspaceEditApplyContext = {
  context: LspModelContext
  model: Monaco.editor.ITextModel
  edit: LspWorkspaceEdit
  label?: string
}

export type LspWorkspaceEditApplier = (params: LspWorkspaceEditApplyContext) => Promise<boolean>

export type LspModelContextEntry = {
  modelUri: string
  context: LspModelContext
}

/** Tracks models where LSP semantic tokens are active so lexical plugin syntax yields cleanly. */
const activeSemanticTokenModels = new Set<string>()
const semanticTokenActiveListeners = new Set<(modelUri: string, active: boolean) => void>()

export function isLspSemanticTokensActiveForModel(modelUri: string): boolean {
  return activeSemanticTokenModels.has(modelUri)
}

export function setLspSemanticTokensActiveForModel(modelUri: string, active: boolean): void {
  const alreadyActive = activeSemanticTokenModels.has(modelUri)
  if (alreadyActive === active) {
    return
  }
  if (active) {
    activeSemanticTokenModels.add(modelUri)
  } else {
    activeSemanticTokenModels.delete(modelUri)
  }
  for (const listener of Array.from(semanticTokenActiveListeners)) {
    listener(modelUri, active)
  }
}

export function onLspSemanticTokensActiveChanged(
  listener: (modelUri: string, active: boolean) => void
): () => void {
  semanticTokenActiveListeners.add(listener)
  return () => {
    semanticTokenActiveListeners.delete(listener)
  }
}

export function clearLspSemanticTokensActiveForTesting(): void {
  activeSemanticTokenModels.clear()
  semanticTokenActiveListeners.clear()
}

export class LspModelContextRegistry {
  private readonly contextsByModelUri = new Map<string, LspModelContext>()
  private readonly customResolvers: LspModelContextResolver[] = []
  private readonly listeners = new Set<() => void>()
  private readonly lifetimes = new Map<string, { controller: AbortController }>()
  private readonly modelsByDocument = new Map<string, Set<string>>()

  registerModelContext(modelUri: string, context: LspModelContext): () => void {
    context.modelUri ??= modelUri
    const previous = this.contextsByModelUri.get(modelUri)
    if (previous) {
      this.updateDocumentIndex(modelUri, previous, false)
      this.lifetimes.get(modelUri)?.controller.abort()
    }
    const lifetime = { controller: new AbortController() }
    context.requestSignal = lifetime.controller.signal
    this.lifetimes.set(modelUri, lifetime)
    this.contextsByModelUri.set(modelUri, context)
    this.updateDocumentIndex(modelUri, context, true)
    this.emitChanged()
    return () => {
      if (this.lifetimes.get(modelUri) === lifetime) {
        lifetime.controller.abort()
        this.updateDocumentIndex(modelUri, context, false)
        this.lifetimes.delete(modelUri)
        this.contextsByModelUri.delete(modelUri)
        this.emitChanged()
      }
    }
  }

  isRegistered(modelUri: string, context: LspModelContext): boolean {
    return this.contextsByModelUri.get(modelUri) === context
  }

  private updateDocumentIndex(modelUri: string, context: LspModelContext, add: boolean): void {
    for (const uri of [context.documentUri, context.liveProjectionUri]) {
      if (!uri) {
        continue
      }
      const key = makeTrackedLspDocumentKey(context.route, uri)
      const models = this.modelsByDocument.get(key) ?? new Set<string>()
      if (add) {
        models.add(modelUri)
        this.modelsByDocument.set(key, models)
      } else if (models.delete(modelUri) && !models.size) {
        this.modelsByDocument.delete(key)
      }
    }
  }

  findRefreshEntries(route: HostRoute, uri: string): LspModelContextEntry[] {
    const models = this.modelsByDocument.get(makeTrackedLspDocumentKey(route, uri))
    return models
      ? Array.from(models, (modelUri) => ({
          modelUri,
          context: this.contextsByModelUri.get(modelUri)!
        }))
      : []
  }

  invalidateRequests(modelUri: string, permanently: boolean): void {
    const lifetime = this.lifetimes.get(modelUri)
    const context = this.contextsByModelUri.get(modelUri)
    if (lifetime && context && !lifetime.controller.signal.aborted) {
      lifetime.controller.abort()
      if (!permanently) {
        lifetime.controller = new AbortController()
        context.requestSignal = lifetime.controller.signal
      }
    }
  }

  registerResolver(resolver: LspModelContextResolver): () => void {
    this.customResolvers.push(resolver)
    this.emitChanged()
    return () => {
      const idx = this.customResolvers.indexOf(resolver)
      if (idx !== -1) {
        this.customResolvers.splice(idx, 1)
        this.emitChanged()
      }
    }
  }

  resolve(model: Monaco.editor.ITextModel): LspModelContext | null {
    // Custom resolvers run newest-first so H2 diff projections override base context cleanly.
    for (let idx = this.customResolvers.length - 1; idx >= 0; idx -= 1) {
      const resolved = this.customResolvers[idx](model)
      if (resolved) {
        return resolved
      }
    }
    return this.contextsByModelUri.get(model.uri.toString()) ?? null
  }

  findEntriesByDocumentUri(documentUri: string, route?: HostRoute): LspModelContextEntry[] {
    const normalizedTarget = normalizeLspUriForMatch(documentUri)
    const expectedHost = route ? hostRouteKey(route) : null
    const primary: LspModelContextEntry[] = []
    const secondaryDiff: LspModelContextEntry[] = []
    for (const [modelUri, context] of this.contextsByModelUri) {
      if (expectedHost && hostRouteKey(context.route) !== expectedHost) {
        continue
      }
      if (normalizeLspUriForMatch(context.documentUri) === normalizedTarget) {
        const entry = { modelUri, context }
        if (isManagedDiffModelUri(modelUri) || context.isShadowDocument) {
          secondaryDiff.push(entry)
        } else {
          primary.push(entry)
        }
      }
    }
    return [...primary, ...secondaryDiff]
  }

  getAllEntries(): LspModelContextEntry[] {
    return [...this.contextsByModelUri.entries()].map(([modelUri, context]) => ({
      modelUri,
      context
    }))
  }

  getMonacoLanguageIdsForLspLanguage(lspLanguageId: string): string[] {
    const result = new Set<string>([lspLanguageId])
    for (const context of this.contextsByModelUri.values()) {
      if (context.languageId === lspLanguageId && context.monacoLanguageId) {
        result.add(context.monacoLanguageId)
      }
    }
    return [...result]
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  clear(): void {
    for (const lifetime of this.lifetimes.values()) {
      lifetime.controller.abort()
    }
    this.lifetimes.clear()
    this.modelsByDocument.clear()
    this.contextsByModelUri.clear()
    this.customResolvers.length = 0
    this.emitChanged()
  }

  private emitChanged(): void {
    for (const listener of Array.from(this.listeners)) {
      listener()
    }
  }
}

export type LspVoidRefreshEmitter = {
  event: Monaco.IEvent<void>
  fire: () => void
  clear: () => void
}

export function createLspVoidRefreshEmitter(): LspVoidRefreshEmitter {
  const listeners = new Set<() => void>()
  return {
    event: (listener) => {
      const fn = (): void => void listener()
      listeners.add(fn)
      return { dispose: () => void listeners.delete(fn) }
    },
    fire: () => Array.from(listeners).forEach((fn) => fn()),
    clear: () => listeners.clear()
  }
}
