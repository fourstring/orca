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
  dispatchArbitratedSave,
  makeArbitratedDocumentKey,
  releaseModelContextRegistration,
  retainModelContextRegistration,
  selectNextAuthoritativeView,
  shouldPromotePrimaryViewOnAttach,
  type ArbitratedDocumentEntry,
  type ArbitratedViewRecord,
  type LspModeARole
} from './lsp-document-sync-arbiter-state'
import { LspDocumentPublisher } from './lsp-publish-document'

export type { LspModeARole }

export type LspSaveSnapshot = {
  text: string
  version: number
  filePath?: string
  captureCurrent?: () => { text: string; version: number } | null
  notifySave?: (text?: string, options?: LspNotifySaveOptions) => void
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
    return (
      !!entry &&
      [...entry.views.values()].some(
        (view) => view.model === model && view.liveContext.isModelContentSynced?.()
      )
    )
  }

  matchesModelTarget(
    route: LspModelContext['route'],
    documentUri: string,
    model: Monaco.editor.ITextModel
  ): boolean {
    const entry = this.entries.get(makeArbitratedDocumentKey(route, documentUri))
    return (
      !!entry &&
      !model.isDisposed() &&
      model.getValue() === entry.targetText &&
      [...entry.views.values()].some((view) => view.model === model)
    )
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
      const publisher = new LspDocumentPublisher(client, params.context.route)
      entry = createArbitratedEntry({
        key,
        context: params.context,
        model,
        publisher,
        leaseGeneration: publisher.leaseGeneration,
        floorVersion: this.highWaterVersionByKey.get(key) ?? 0,
        viewId
      })
      this.entries.set(key, entry)
    }

    const activeEntry = entry
    const liveContext = retainModelContextRegistration(activeEntry, model, () => {
      const context = createArbitratedLiveContext({
        context: params.context,
        client,
        model,
        modelUri,
        entry: activeEntry
      })
      const unregister = this.registry.registerModelContext(modelUri, context)
      const language = model.onDidChangeLanguage((event) => {
        context.monacoLanguageId = event.newLanguage
        this.registry.reconcileCapabilities()
      })
      return {
        context,
        unregister: () => {
          language.dispose()
          unregister()
        }
      }
    })
    const viewRecord: ArbitratedViewRecord = { viewId, model, role, hasEdited: false, liveContext }
    activeEntry.views.set(viewId, viewRecord)

    let disposed = false
    if (isFirstView) {
      void client.ensureEventStream(activeEntry.route).catch(() => undefined)
      void client.ensureSession(activeEntry.route, activeEntry.scope).catch(() => undefined)
      this.publish(activeEntry)
    } else {
      const currentText = model.getValue()
      if (shouldPromotePrimaryViewOnAttach(activeEntry, role, currentText)) {
        this.publishChange(activeEntry, [{ text: currentText }], currentText, viewId)
      } else if (currentText === activeEntry.targetText) {
        this.registry.diagnosticsSync.hydrateModelFromCachedPushDiagnostics(model, liveContext)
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
      if (nextText === activeEntry.targetText) {
        this.registry.diagnosticsSync.hydrateModelFromCachedPushDiagnostics(model, liveContext)
        return
      }
      const changes = computeArbitratedContentChanges(event, activeEntry.targetText, nextText)
      this.publishChange(activeEntry, changes, nextText, viewId)
    })

    const dispose = (): void => {
      if (disposed) {
        return
      }
      disposed = true
      contentSub.dispose()
      willDisposeSub.dispose()
      activeEntry.views.delete(viewId)
      releaseModelContextRegistration(activeEntry, model)
      if (this.entries.get(key) !== activeEntry) {
        return
      }
      if (activeEntry.views.size === 0) {
        activeEntry.publisher.dispose()
        this.highWaterVersionByKey.set(key, activeEntry.version)
        this.entries.delete(key)
        this.registry.diagnosticsSync.clearCachedPushDiagnostics(
          activeEntry.route,
          activeEntry.documentUri
        )
        void client
          .syncDocument(
            activeEntry.route,
            {
              ...activeEntry.scope,
              documentUri: activeEntry.documentUri,
              syncKind: 'close',
              version: activeEntry.version
            },
            { leaseGeneration: activeEntry.leaseGeneration }
          )
          .catch(() => undefined)
      } else if (activeEntry.authoritativeViewId === viewId) {
        this.handoffAuthoritativeView(activeEntry)
      }
    }

    const willDisposeSub = model.onWillDispose(dispose)

    const isAttachmentActive = (): boolean =>
      !disposed && !model.isDisposed() && this.entries.get(key) === activeEntry
    const captureCurrent = (): { text: string; version: number } | null =>
      isAttachmentActive() ? { text: model.getValue(), version: activeEntry.version } : null
    const notifySave = (text?: string, options?: LspNotifySaveOptions): void => {
      if (!isAttachmentActive()) {
        return
      }
      dispatchArbitratedSave({
        entry: activeEntry,
        viewRecord,
        model,
        client,
        publishFullChange: (savedText) =>
          this.publishChange(activeEntry, [{ text: savedText }], savedText, viewId),
        text,
        isAsyncSnapshot: options?.isAsyncSnapshot,
        savedVersion: options?.savedVersion
      })
    }

    return {
      captureSaveSnapshot: () => {
        const current = captureCurrent()
        return current
          ? { ...current, filePath: activeEntry.scope.filePath, captureCurrent, notifySave }
          : null
      },
      notifySave,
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
    if (survivingText !== entry.targetText) {
      this.publishChange(entry, [{ text: survivingText }], survivingText, nextOwner.viewId)
    } else {
      this.registry.diagnosticsSync.hydrateModelFromCachedPushDiagnostics(
        nextOwner.model,
        nextOwner.liveContext
      )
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
    entry.targetText = nextText
    this.highWaterVersionByKey.set(entry.key, entry.version)
    for (const candidate of entry.views.values()) {
      if (!candidate.model.isDisposed() && candidate.model.getValue() !== nextText) {
        this.registry.diagnosticsSync.clearModelMarkers(candidate.model.uri.toString())
      }
    }
    this.publish(entry, contentChanges)
  }

  private publish(
    entry: ArbitratedDocumentEntry,
    contentChanges?: LspTextDocumentContentChangeEvent[]
  ): void {
    const { version } = entry
    entry.publisher.publish(
      {
        ...entry.scope,
        documentUri: entry.documentUri,
        version,
        ...(contentChanges
          ? { syncKind: 'change', contentChanges }
          : { syncKind: 'open', text: entry.targetText })
      },
      () => entry.targetText
    )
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
