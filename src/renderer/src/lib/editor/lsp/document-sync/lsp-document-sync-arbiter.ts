import type * as Monaco from 'monaco-editor'
import type { LspTextDocumentContentChangeEvent } from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { LspModelContext } from '../monaco-bridge/lsp-model-context-store'
import {
  getMonacoLspCapabilityRegistry,
  type MonacoLspCapabilityRegistry
} from '../monaco-bridge/monaco-lsp-capability-registry'
import {
  computeArbitratedContentChanges,
  createArbitratedEntry,
  createArbitratedLiveContext,
  makeArbitratedDocumentKey,
  refreshSyncedViewsAfterPublish,
  releaseModelContextRegistration,
  resolveArbitratedSavePlan,
  retainModelContextRegistration,
  selectNextAuthoritativeView,
  shouldPromotePrimaryViewOnAttach,
  type ArbitratedDocumentEntry,
  type ArbitratedViewRecord,
  type LspModeARole
} from './lsp-document-sync-arbiter-state'

export type { LspModeARole }

export type LspSaveSnapshot = {
  text: string
  version: number
}

export type LspNotifySaveOptions = {
  isAsyncSnapshot?: boolean
  savedVersion?: number
}

export type LspArbitratedDocumentAttachment = {
  captureSaveSnapshot: () => LspSaveSnapshot | null
  notifySave: (text?: string, options?: LspNotifySaveOptions) => void
  getSyncedVersion: () => number
  dispose: () => void
}

export class LspDocumentSyncArbiter {
  private readonly entries = new Map<string, ArbitratedDocumentEntry>()
  private readonly highWaterVersionByKey = new Map<string, number>()
  private nextViewId = 1

  constructor(private readonly registry: MonacoLspCapabilityRegistry) {}

  getActiveViewCount(route: LspModelContext['route'], documentUri: string): number {
    return this.entries.get(makeArbitratedDocumentKey(route, documentUri))?.views.size ?? 0
  }

  isModelSynced(
    route: LspModelContext['route'],
    documentUri: string,
    model: Monaco.editor.ITextModel
  ): boolean {
    if (model.isDisposed()) {
      return false
    }
    const entry = this.entries.get(makeArbitratedDocumentKey(route, documentUri))
    return Boolean(entry && model.getValue() === entry.lastSyncedText)
  }

  attachModeAModel(params: {
    model: Monaco.editor.ITextModel
    context: LspModelContext
    role?: LspModeARole
  }): LspArbitratedDocumentAttachment {
    const { model } = params
    const role: LspModeARole = params.role ?? 'primary'
    const client = this.registry.client
    const key = makeArbitratedDocumentKey(params.context.route, params.context.documentUri)
    const modelUri = model.uri.toString()
    const viewId = this.nextViewId++

    let entry = this.entries.get(key)
    const isFirstView = !entry
    if (!entry) {
      entry = createArbitratedEntry({
        key,
        context: params.context,
        model,
        floorVersion: this.highWaterVersionByKey.get(key) ?? 0,
        viewId
      })
      this.entries.set(key, entry)
    }

    const activeEntry = entry
    const readSyncedText = (): string => activeEntry.lastSyncedText
    const { liveContext, isModelContentSynced } = createArbitratedLiveContext({
      context: params.context,
      model,
      modelUri,
      entry: activeEntry
    })

    retainModelContextRegistration(activeEntry, modelUri, () =>
      this.registry.registerModelContext(modelUri, liveContext)
    )
    const viewRecord: ArbitratedViewRecord = { viewId, model, role, hasEdited: false, liveContext }
    activeEntry.views.set(viewId, viewRecord)

    let disposed = false
    void client.ensureEventStream(activeEntry.route).catch(() => undefined)
    void client
      .ensureSession(activeEntry.route, activeEntry.scope)
      .then(() => {
        if (!disposed && !model.isDisposed()) {
          this.registry.reconcileCapabilities()
          if (isModelContentSynced()) {
            void this.registry.pullDiagnosticsForModel(model)
            this.registry.refreshSemanticTokens()
          }
        }
      })
      .catch(() => undefined)

    if (isFirstView) {
      void client
        .syncDocument(
          activeEntry.route,
          {
            ...activeEntry.scope,
            documentUri: activeEntry.documentUri,
            syncKind: 'open',
            version: activeEntry.version,
            text: activeEntry.lastSyncedText
          },
          { getText: readSyncedText }
        )
        .then(() => {
          if (!disposed && !model.isDisposed()) {
            this.registry.refreshSemanticTokens()
          }
        })
        .catch(() => undefined)
    } else {
      const currentText = model.getValue()
      if (shouldPromotePrimaryViewOnAttach(activeEntry, role, currentText)) {
        this.publishChange(activeEntry, [{ text: currentText }], currentText, viewId)
      } else if (currentText === activeEntry.lastSyncedText) {
        this.registry.diagnosticsSync.hydrateModelFromCachedPushDiagnostics(model, liveContext)
        void this.registry.pullDiagnosticsForModel(model)
        // Secondary views (e.g. Diff modified pane) miss Monaco's mount-time semantic fetch before attach runs.
        this.registry.refreshSemanticTokens()
      } else {
        this.registry.diagnosticsSync.clearModelMarkers(modelUri)
      }
    }

    const contentSub = model.onDidChangeContent((event) => {
      if (disposed || model.isDisposed() || this.entries.get(key) !== activeEntry) {
        return
      }
      viewRecord.hasEdited = true
      const nextText = model.getValue()
      if (nextText === activeEntry.lastSyncedText) {
        this.registry.diagnosticsSync.hydrateModelFromCachedPushDiagnostics(model, liveContext)
        void this.registry.pullDiagnosticsForModel(model)
        this.registry.refreshSemanticTokens()
        return
      }
      const changes = computeArbitratedContentChanges(event, activeEntry.lastSyncedText, nextText)
      this.publishChange(activeEntry, changes, nextText, viewId)
    })

    const languageSub = model.onDidChangeLanguage((event) => {
      if (!disposed) {
        liveContext.monacoLanguageId = event.newLanguage
        this.registry.reconcileCapabilities()
      }
    })

    const dispose = (): void => {
      if (disposed) {
        return
      }
      disposed = true
      contentSub.dispose()
      languageSub.dispose()
      willDisposeSub.dispose()
      activeEntry.views.delete(viewId)
      releaseModelContextRegistration(activeEntry, modelUri)
      if (this.entries.get(key) !== activeEntry) {
        return
      }
      if (activeEntry.views.size === 0) {
        this.highWaterVersionByKey.set(key, activeEntry.version)
        this.entries.delete(key)
        this.registry.diagnosticsSync.clearCachedPushDiagnostics(
          activeEntry.route,
          activeEntry.documentUri
        )
        void client
          .syncDocument(activeEntry.route, {
            ...activeEntry.scope,
            documentUri: activeEntry.documentUri,
            syncKind: 'close',
            version: activeEntry.version
          })
          .catch(() => undefined)
      } else if (activeEntry.authoritativeViewId === viewId) {
        this.handoffAuthoritativeView(activeEntry)
      }
    }

    const willDisposeSub = model.onWillDispose(dispose)

    return {
      captureSaveSnapshot: () =>
        disposed || model.isDisposed() || this.entries.get(key) !== activeEntry
          ? null
          : { text: model.getValue(), version: activeEntry.version },
      notifySave: (text?: string, options?: LspNotifySaveOptions) => {
        if (disposed || model.isDisposed() || this.entries.get(key) !== activeEntry) {
          return
        }
        const modelText = model.getValue()
        const savedText = text ?? modelText
        const plan = resolveArbitratedSavePlan({
          entry: activeEntry,
          modelText,
          savedText,
          isAsyncSnapshot: options?.isAsyncSnapshot,
          savedVersion: options?.savedVersion
        })
        if (!plan.staleSnapshot) {
          viewRecord.hasEdited = false
          activeEntry.authoritativeViewId = viewId
          if (plan.needsFullChange) {
            this.publishChange(activeEntry, [{ text: savedText }], savedText, viewId)
          }
        }
        const includeSavedVersion = plan.staleSnapshot || options?.savedVersion !== undefined
        void client
          .syncDocument(activeEntry.route, {
            ...activeEntry.scope,
            documentUri: activeEntry.documentUri,
            syncKind: 'save',
            version: plan.committedVersion,
            ...(includeSavedVersion ? { savedVersion: plan.committedVersion } : {}),
            text: savedText
          })
          .catch(() => undefined)
      },
      getSyncedVersion: () => activeEntry.version,
      dispose
    }
  }

  private handoffAuthoritativeView(entry: ArbitratedDocumentEntry): void {
    const nextOwner = selectNextAuthoritativeView(entry)
    if (!nextOwner) {
      return
    }
    entry.authoritativeViewId = nextOwner.viewId
    const survivingText = nextOwner.model.getValue()
    if (survivingText !== entry.lastSyncedText) {
      this.publishChange(entry, [{ text: survivingText }], survivingText, nextOwner.viewId)
    } else {
      this.registry.diagnosticsSync.hydrateModelFromCachedPushDiagnostics(
        nextOwner.model,
        nextOwner.liveContext
      )
      void this.registry.pullDiagnosticsForModel(nextOwner.model)
      this.registry.refreshSemanticTokens()
    }
  }

  private publishChange(
    entry: ArbitratedDocumentEntry,
    contentChanges: LspTextDocumentContentChangeEvent[],
    nextText: string,
    authoritativeViewId: number
  ): void {
    entry.authoritativeViewId = authoritativeViewId
    entry.version += 1
    entry.lastSyncedText = nextText
    this.highWaterVersionByKey.set(entry.key, entry.version)
    for (const candidate of entry.views.values()) {
      if (!candidate.model.isDisposed() && candidate.model.getValue() !== nextText) {
        this.registry.diagnosticsSync.clearModelMarkers(candidate.model.uri.toString())
      }
    }
    void this.registry.client
      .syncDocument(
        entry.route,
        {
          ...entry.scope,
          documentUri: entry.documentUri,
          syncKind: 'change',
          version: entry.version,
          contentChanges
        },
        { getText: () => entry.lastSyncedText }
      )
      .then(() => {
        refreshSyncedViewsAfterPublish({
          entry,
          authoritativeViewId,
          pullDiagnosticsForModel: (targetModel) =>
            this.registry.pullDiagnosticsForModel(targetModel),
          refreshSemanticTokens: () => this.registry.refreshSemanticTokens()
        })
      })
      .catch(() => undefined)
  }
}

const arbitersByRegistry = new WeakMap<MonacoLspCapabilityRegistry, LspDocumentSyncArbiter>()

export function getLspDocumentSyncArbiter(
  registry: MonacoLspCapabilityRegistry = getMonacoLspCapabilityRegistry()
): LspDocumentSyncArbiter {
  let arbiter = arbitersByRegistry.get(registry)
  if (!arbiter) {
    arbiter = new LspDocumentSyncArbiter(registry)
    arbitersByRegistry.set(registry, arbiter)
  }
  return arbiter
}
