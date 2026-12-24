import type * as Monaco from 'monaco-editor'
import { hostRouteKey } from '../../../../runtime/lsp/lsp-runtime-client'
import {
  captureHostIdentityFence,
  isHostIdentityContinued
} from '../../../../runtime/rpc/environment-revisions/host-identity-fence'
import { LspDocumentPublisher } from '../document-sync/lsp-publish-document'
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
  const fence = captureHostIdentityFence(baseContext.route)
  let publisher: LspDocumentPublisher | undefined
  let shadowVersion = 0
  let projectionRevision = 0
  let lastOpenedText = ''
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
    if (!publisher) {
      return
    }
    const closing = publisher.leaseGeneration
    publisher.dispose()
    publisher = undefined
    projectionRevision++
    void client
      .syncDocument(
        baseContext.route,
        {
          ...shadowScope,
          documentUri: shadow.shadowUri,
          syncKind: 'close',
          version: shadowVersion
        },
        { leaseGeneration: closing }
      )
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
      if (publisher || !isHostIdentityContinued(fence)) {
        return
      }
      const shouldReEnsure = sessionEnsured || params.ensureSessionOnMount !== false
      sessionEnsured = false
      if (shouldReEnsure) {
        ensureWorkspaceSession()
      }
    }
  })

  const ensureShadowOpened = (): boolean => {
    if (disposed || model.isDisposed() || !isHostIdentityContinued(fence)) {
      return false
    }
    armIdleTimer()
    const currentText = model.getValue()
    const opening = !publisher
    if (!opening && currentText === lastOpenedText) {
      return true
    }
    publisher ??= new LspDocumentPublisher(client, baseContext.route)
    const version = ++shadowVersion
    lastOpenedText = currentText
    publisher.publish(
      {
        ...shadowScope,
        documentUri: shadow.shadowUri,
        version,
        ...(opening
          ? { syncKind: 'open', text: currentText }
          : { syncKind: 'change', contentChanges: [{ text: currentText }] })
      },
      () => lastOpenedText
    )
    return true
  }

  const denyPlaceholder: LspModelContext = {
    ...baseContext,
    modelUri,
    filePath: shadow.shadowFilePath,
    documentUri: shadow.shadowUri,
    liveProjectionUri: params.liveWorkspaceContext?.documentUri,
    monacoLanguageId: currentMonacoLanguageId,
    isShadowDocument: true,
    canServeMethod: () => false,
    beforeDispatchRequest: () => false
  }
  const unregisterBaseContext = registry.registerModelContext(modelUri, denyPlaceholder)

  const unregisterResolver = registry.registerModelContextResolver((candidate) => {
    if (disposed || candidate !== model) {
      return null
    }
    const revision = projectionRevision
    const modelVersion = model.getVersionId()
    const context = resolveDiffSnapshotModelContext({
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
      isShadowOpen: () => !!publisher,
      semanticTokensAllowed,
      ensureShadowOpened
    })
    const isSibling = context.documentUri === shadow.shadowUri
    return {
      ...context,
      requestSignal: denyPlaceholder.requestSignal,
      isCurrentProjection: () =>
        !disposed &&
        !model.isDisposed() &&
        revision === projectionRevision &&
        modelVersion === model.getVersionId() &&
        isHostIdentityContinued(fence) &&
        selectActiveDiffSnapshotStrategy(registry, sessionContext, Boolean(params.hunkMapper)) ===
          (isSibling ? 'shadow-sibling' : 'hunk-mapped'),
      ...(isSibling
        ? {
            getLeaseGeneration: () => publisher?.leaseGeneration,
            getSyncedVersion: () => shadowVersion,
            isInitialOpenPending: () => publisher?.isInitialPublishPending() === true
          }
        : {})
    }
  })

  // Monaco fetches semantic tokens on model creation before this resolver is registered.
  maybeRefreshSemanticTokens()

  const setSemanticTokensAllowed = (allowed: boolean): void => {
    if (disposed || semanticTokensAllowed === allowed) {
      return
    }
    semanticTokensAllowed = allowed
    projectionRevision++
    if (allowed) {
      ensureWorkspaceSession()
      maybeRefreshSemanticTokens()
    }
  }

  const notifyDiffUpdated = (): void => {
    projectionRevision++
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
    isShadowOpen: () => !!publisher,
    ensureWorkspaceSession,
    setSemanticTokensAllowed,
    notifyDiffUpdated,
    dispose
  }
}
