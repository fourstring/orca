import type * as Monaco from 'monaco-editor'
import {
  createDefaultOrcaPeekModelTextLoader,
  type OrcaPeekModelTextLoader,
  type PeekLoadedModelContent
} from './orca-peek-model-text-loader'
import {
  createImmortalModelReference,
  createTextEditorModelWrapper,
  isModelAttachedToNonPeekEditor,
  type MonacoResolvedTextEditorModel,
  type MonacoTextModelReference,
  type PeekModelHostApi
} from './orca-peek-model-wrapper'

export type { MonacoResolvedTextEditorModel, MonacoTextModelReference, PeekModelHostApi }

type TrackedPeekModelEntry = {
  uriKey: string
  model: Monaco.editor.ITextModel
  refCount: number
  willDisposeSub: Monaco.IDisposable
}

export type InternalStandaloneTextModelService = {
  createModelReference?: (resource: Monaco.Uri) => Promise<MonacoTextModelReference>
  __orcaPeekModelServiceInstalled?: boolean
}

export type OrcaPeekModelReferenceServiceOptions = {
  monaco: PeekModelHostApi
  loadText?: OrcaPeekModelTextLoader
  isModelAttachedToEditor?: (model: Monaco.editor.ITextModel) => boolean
}

export class OrcaPeekModelReferenceService {
  private readonly monaco: PeekModelHostApi
  private loadText: OrcaPeekModelTextLoader
  private readonly isModelAttachedToEditor: (model: Monaco.editor.ITextModel) => boolean
  private readonly peekEntries = new Map<string, TrackedPeekModelEntry>()
  private readonly inFlightLoads = new Map<string, Promise<PeekLoadedModelContent>>()

  constructor(options: OrcaPeekModelReferenceServiceOptions) {
    this.monaco = options.monaco
    this.loadText = options.loadText ?? createDefaultOrcaPeekModelTextLoader()
    this.isModelAttachedToEditor =
      options.isModelAttachedToEditor ??
      ((model) => isModelAttachedToNonPeekEditor(this.monaco, model))
  }

  setTextLoader(loader: OrcaPeekModelTextLoader): void {
    this.loadText = loader
  }

  async createModelReference(resource: Monaco.Uri): Promise<MonacoTextModelReference> {
    const uriKey = resource.toString()

    // Reuse an active Peek-owned temporary model by bumping its ref-count.
    const existingPeek = this.getLivePeekEntry(uriKey)
    if (existingPeek) {
      return this.acquireTrackedReference(existingPeek)
    }

    // Live user/tab models are never owned or disposed by Peek.
    const liveModel = this.monaco.editor.getModel(resource)
    if (liveModel && !liveModel.isDisposed()) {
      return createImmortalModelReference(liveModel)
    }

    const loaded = await this.loadTextCoalesced(uriKey, resource)

    // Re-check after async load: another Peek or a real editor may have created the model.
    const postLoadPeek = this.getLivePeekEntry(uriKey)
    if (postLoadPeek) {
      return this.acquireTrackedReference(postLoadPeek)
    }
    const postLoadLive = this.monaco.editor.getModel(resource)
    if (postLoadLive && !postLoadLive.isDisposed()) {
      return createImmortalModelReference(postLoadLive)
    }

    const model = this.monaco.editor.createModel(loaded.text, loaded.languageId, resource)
    const entry: TrackedPeekModelEntry = {
      uriKey,
      model,
      refCount: 0,
      willDisposeSub:
        typeof model.onWillDispose === 'function'
          ? model.onWillDispose(() => {
              if (this.peekEntries.get(uriKey) === entry) {
                this.peekEntries.delete(uriKey)
              }
            })
          : { dispose: () => {} }
    }
    this.peekEntries.set(uriKey, entry)
    return this.acquireTrackedReference(entry)
  }

  getActivePeekRefCount(uri: string): number {
    return this.peekEntries.get(uri)?.refCount ?? 0
  }

  getTrackedPeekModelCount(): number {
    return this.peekEntries.size
  }

  dispose(): void {
    for (const entry of Array.from(this.peekEntries.values())) {
      entry.willDisposeSub.dispose()
      if (!entry.model.isDisposed() && !this.isModelAttachedToEditor(entry.model)) {
        entry.model.dispose()
      }
    }
    this.peekEntries.clear()
    this.inFlightLoads.clear()
  }

  private getLivePeekEntry(uriKey: string): TrackedPeekModelEntry | null {
    const entry = this.peekEntries.get(uriKey)
    if (!entry) {
      return null
    }
    if (entry.model.isDisposed()) {
      entry.willDisposeSub.dispose()
      this.peekEntries.delete(uriKey)
      return null
    }
    return entry
  }

  private loadTextCoalesced(uriKey: string, resource: Monaco.Uri): Promise<PeekLoadedModelContent> {
    const existing = this.inFlightLoads.get(uriKey)
    if (existing) {
      return existing
    }
    const pending = this.loadText(resource).finally(() => {
      if (this.inFlightLoads.get(uriKey) === pending) {
        this.inFlightLoads.delete(uriKey)
      }
    })
    this.inFlightLoads.set(uriKey, pending)
    return pending
  }

  private acquireTrackedReference(entry: TrackedPeekModelEntry): MonacoTextModelReference {
    entry.refCount += 1
    const wrapper = createTextEditorModelWrapper(entry.model, true)
    let released = false
    return {
      object: wrapper,
      dispose: () => {
        if (released) {
          return
        }
        released = true
        wrapper.dispose()
        if (this.peekEntries.get(entry.uriKey) !== entry) {
          return
        }
        entry.refCount = Math.max(0, entry.refCount - 1)
        if (entry.refCount > 0) {
          return
        }
        this.peekEntries.delete(entry.uriKey)
        entry.willDisposeSub.dispose()
        if (!entry.model.isDisposed() && !this.isModelAttachedToEditor(entry.model)) {
          entry.model.dispose()
        }
      }
    }
  }
}

let sharedPeekService: OrcaPeekModelReferenceService | null = null
let restoreStandaloneHook: (() => void) | null = null
let defaultTextModelServiceResolver: (() => InternalStandaloneTextModelService | null) | null = null

export function setDefaultStandaloneTextModelServiceResolver(
  resolver: (() => InternalStandaloneTextModelService | null) | null
): void {
  defaultTextModelServiceResolver = resolver
}

export function getOrcaPeekModelReferenceService(): OrcaPeekModelReferenceService | null {
  return sharedPeekService
}

export function setOrcaPeekModelTextLoaderForTesting(loader: OrcaPeekModelTextLoader | null): void {
  if (!sharedPeekService) {
    return
  }
  sharedPeekService.setTextLoader(loader ?? createDefaultOrcaPeekModelTextLoader())
}

export function installOrcaPeekModelReferenceService(
  monacoApi: PeekModelHostApi,
  options?: {
    textModelService?: InternalStandaloneTextModelService | null
    loadText?: OrcaPeekModelTextLoader
    isModelAttachedToEditor?: (model: Monaco.editor.ITextModel) => boolean
  }
): Monaco.IDisposable {
  const targetService =
    options && 'textModelService' in options
      ? (options.textModelService ?? null)
      : (defaultTextModelServiceResolver?.() ?? null)

  // Private Monaco standalone services can shift across versions; no-op safely if unavailable.
  if (!targetService || typeof targetService.createModelReference !== 'function') {
    return { dispose: () => {} }
  }

  if (targetService.__orcaPeekModelServiceInstalled && sharedPeekService && !options) {
    return { dispose: () => {} }
  }

  restoreStandaloneHook?.()
  sharedPeekService?.dispose()

  const service = new OrcaPeekModelReferenceService({
    monaco: monacoApi,
    loadText: options?.loadText,
    isModelAttachedToEditor: options?.isModelAttachedToEditor
  })
  const originalCreateModelReference = targetService.createModelReference.bind(targetService)

  targetService.createModelReference = (resource: Monaco.Uri) =>
    service.createModelReference(resource)
  targetService.__orcaPeekModelServiceInstalled = true
  sharedPeekService = service

  const restore = (): void => {
    if (targetService) {
      targetService.createModelReference = originalCreateModelReference
      delete targetService.__orcaPeekModelServiceInstalled
    }
    service.dispose()
    if (sharedPeekService === service) {
      sharedPeekService = null
    }
    if (restoreStandaloneHook === restore) {
      restoreStandaloneHook = null
    }
  }
  restoreStandaloneHook = restore

  return { dispose: restore }
}
