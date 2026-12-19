import type * as Monaco from 'monaco-editor'
import { hostRouteKey } from '../../../../runtime/lsp/lsp-runtime-client'
import {
  computeShadowRevisionHash,
  encodeShadowSiblingUri
} from '../../../../../../shared/lsp/uri-mapping/lsp-document-uri-codec'
import type { LspModelContext } from '../monaco-bridge/lsp-model-context-store'
import {
  getMonacoLspCapabilityRegistry,
  type MonacoLspCapabilityRegistry
} from '../monaco-bridge/monaco-lsp-capability-registry'
import type { DiffHunkPositionMapper } from './diff-hunk-position-mapper'
import {
  buildSnapshotSessionScope,
  hasActiveSemanticTokensSupport,
  resolveDiffSnapshotModelContext,
  selectActiveDiffSnapshotStrategy
} from './diff-snapshot-strategy-selector'

export const SHADOW_DOCUMENT_IDLE_TTL_MS = 30_000

export type DiffSnapshotShadowDocumentAttachment = {
  readonly isShadowOpen: () => boolean
  ensureWorkspaceSession: () => void
  setSemanticTokensAllowed: (allowed: boolean) => void
  notifyDiffUpdated: () => void
  dispose: () => void
}

export type AttachDiffSnapshotModelParams = {
  model: Monaco.editor.ITextModel
  baseContext: LspModelContext
  liveWorkspaceContext?: LspModelContext | null
  isLiveTargetSynced?: () => boolean
  snapshotIdentity: string
  hunkMapper?: DiffHunkPositionMapper | null
  isModelFocused?: () => boolean
  ensureSessionOnMount?: boolean
  allowSemanticTokens?: boolean
  idleTtlMs?: number
  registry?: MonacoLspCapabilityRegistry
}

export function attachDiffSnapshotModelToLsp(
  params: AttachDiffSnapshotModelParams
): DiffSnapshotShadowDocumentAttachment {
  const { model, baseContext } = params
  const registry = params.registry ?? getMonacoLspCapabilityRegistry()
  const client = registry.client
  const idleTtlMs = params.idleTtlMs ?? SHADOW_DOCUMENT_IDLE_TTL_MS
  const modelUri = model.uri.toString()
  const shadow = encodeShadowSiblingUri({
    filePath: baseContext.filePath,
    revisionKey: computeShadowRevisionHash(baseContext.filePath, params.snapshotIdentity)
  })
  const sessionContext = params.liveWorkspaceContext ?? baseContext
  const sessionScope = buildSnapshotSessionScope(sessionContext)
  const shadowScope = {
    ...buildSnapshotSessionScope(baseContext),
    filePath: shadow.shadowFilePath,
    isShadowDocument: true as const
  }

  let disposed = false
  let sessionEnsured = false
  let semanticTokensAllowed = params.allowSemanticTokens ?? true
  let shadowOpen = false
  let shadowVersion = 0
  let lastOpenedText = ''
  let openInFlight: Promise<void> | null = null
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let currentMonacoLanguageId = model.getLanguageId()

  const clearIdleTimer = (): void => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
  }

  const closeShadowDocument = (): void => {
    clearIdleTimer()
    if (!shadowOpen && !openInFlight) {
      return
    }
    shadowOpen = false
    openInFlight = null
    void client
      .syncDocument(baseContext.route, {
        ...shadowScope,
        documentUri: shadow.shadowUri,
        syncKind: 'close',
        version: shadowVersion
      })
      .catch(() => undefined)
  }

  const armIdleTimer = (): void => {
    clearIdleTimer()
    if (!disposed) {
      idleTimer = setTimeout(() => {
        idleTimer = null
        closeShadowDocument()
      }, idleTtlMs)
    }
  }

  const canRequestSemanticTokens = (): boolean =>
    !disposed &&
    !model.isDisposed() &&
    semanticTokensAllowed &&
    selectActiveDiffSnapshotStrategy(registry, sessionContext, Boolean(params.hunkMapper)) !==
      'disabled' &&
    hasActiveSemanticTokensSupport(registry, sessionContext)

  const maybeRefreshSemanticTokens = (): void => {
    if (canRequestSemanticTokens()) {
      registry.refreshSemanticTokens()
    }
  }

  const ensureWorkspaceSession = (): void => {
    if (!disposed && !sessionEnsured) {
      sessionEnsured = true
      void client.ensureEventStream(sessionContext.route).catch(() => undefined)
      void client
        .ensureSession(sessionContext.route, sessionScope)
        .then(() => {
          if (!disposed && !model.isDisposed()) {
            registry.reconcileCapabilities()
            maybeRefreshSemanticTokens()
          }
        })
        .catch(() => undefined)
    }
  }

  if (params.ensureSessionOnMount !== false) {
    ensureWorkspaceSession()
  }
  const unsubscribeReconnect = client.onHostReconnected?.((reconnectedRoute) => {
    if (!disposed && hostRouteKey(reconnectedRoute) === hostRouteKey(sessionContext.route)) {
      if (shadowOpen || openInFlight) {
        closeShadowDocument()
      } else {
        clearIdleTimer()
      }
      const shouldReEnsure = sessionEnsured || params.ensureSessionOnMount !== false
      sessionEnsured = false
      if (shouldReEnsure) {
        ensureWorkspaceSession()
      }
    }
  })

  const readShadowText = (): string => (model.isDisposed() ? lastOpenedText : model.getValue())

  const ensureShadowOpened = async (): Promise<boolean> => {
    if (disposed || model.isDisposed()) {
      return false
    }
    armIdleTimer()
    const currentText = model.getValue()
    if (shadowOpen) {
      if (openInFlight) {
        await openInFlight
      }
      if (disposed || !shadowOpen) {
        return false
      }
      if (currentText !== lastOpenedText) {
        shadowVersion += 1
        lastOpenedText = currentText
        await client
          .syncDocument(
            baseContext.route,
            {
              ...shadowScope,
              documentUri: shadow.shadowUri,
              syncKind: 'change',
              version: shadowVersion,
              contentChanges: [{ text: currentText }]
            },
            { getText: readShadowText }
          )
          .catch(() => undefined)
      }
      armIdleTimer()
      return !disposed && shadowOpen
    }

    shadowOpen = true
    shadowVersion += 1
    lastOpenedText = currentText
    const task = client
      .syncDocument(
        baseContext.route,
        {
          ...shadowScope,
          documentUri: shadow.shadowUri,
          syncKind: 'open',
          version: shadowVersion,
          text: currentText
        },
        { getText: readShadowText }
      )
      .then(() => undefined)
      .catch(() => undefined)
    openInFlight = task
    await task
    if (openInFlight === task) {
      openInFlight = null
    }
    if (disposed || !shadowOpen) {
      return false
    }
    armIdleTimer()
    return true
  }

  const denyPlaceholder: LspModelContext = {
    ...baseContext,
    modelUri,
    filePath: shadow.shadowFilePath,
    documentUri: shadow.shadowUri,
    monacoLanguageId: currentMonacoLanguageId,
    isShadowDocument: true,
    canServeMethod: () => false,
    beforeDispatchRequest: () => false
  }
  const unregisterBaseContext = registry.registerModelContext(modelUri, denyPlaceholder)

  const unregisterResolver = registry.registerModelContextResolver((candidate) => {
    if (disposed || candidate.uri.toString() !== modelUri) {
      return null
    }
    return resolveDiffSnapshotModelContext({
      registry,
      model,
      modelUri,
      monacoLanguageId: currentMonacoLanguageId,
      baseContext,
      sessionContext,
      liveWorkspaceContext: params.liveWorkspaceContext,
      shadowFilePath: shadow.shadowFilePath,
      shadowUri: shadow.shadowUri,
      denyPlaceholder,
      hunkMapper: params.hunkMapper,
      isLiveTargetSynced: params.isLiveTargetSynced,
      isFocused: () => params.isModelFocused?.() === true,
      isShadowOpen: () => shadowOpen,
      semanticTokensAllowed,
      ensureShadowOpened
    })
  })

  // Monaco fetches semantic tokens on model creation before this resolver is registered.
  maybeRefreshSemanticTokens()

  const setSemanticTokensAllowed = (allowed: boolean): void => {
    if (disposed || semanticTokensAllowed === allowed) {
      return
    }
    semanticTokensAllowed = allowed
    if (allowed) {
      ensureWorkspaceSession()
      maybeRefreshSemanticTokens()
    }
  }

  const notifyDiffUpdated = (): void => {
    if (
      canRequestSemanticTokens() &&
      selectActiveDiffSnapshotStrategy(registry, sessionContext, Boolean(params.hunkMapper)) ===
        'hunk-mapped'
    ) {
      registry.refreshSemanticTokens()
    }
  }

  const languageSub = model.onDidChangeLanguage((event) => {
    if (!disposed) {
      currentMonacoLanguageId = event.newLanguage
      denyPlaceholder.monacoLanguageId = event.newLanguage
      registry.reconcileCapabilities()
      maybeRefreshSemanticTokens()
    }
  })

  const dispose = (): void => {
    if (!disposed) {
      disposed = true
      unsubscribeReconnect?.()
      languageSub.dispose()
      willDisposeSub.dispose()
      closeShadowDocument()
      unregisterResolver()
      unregisterBaseContext()
    }
  }

  const willDisposeSub = model.onWillDispose(dispose)

  return {
    isShadowOpen: () => shadowOpen,
    ensureWorkspaceSession,
    setSemanticTokensAllowed,
    notifyDiffUpdated,
    dispose
  }
}
