import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import { sessionSupportsLspRequestMethod } from '../../../../shared/lsp/lsp-method-capability-match'
import type {
  LspApplyWorkspaceEditResult,
  LspNotifyResult,
  LspReadExternalDefinitionResult,
  LspRestartSessionResult,
  LspStatusListResult,
  LspSyncDocumentResult
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { HostRouteUnverifiableError } from '../rpc/calls/host-route-call'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import {
  bridgeLspCancellation,
  callFencedLspHostRoute,
  createClientDocumentSendQueue,
  type LspRequestCallOptions
} from './lsp-cancellation-bridge'
import { LspDocumentSyncTracker } from './lsp-document-sync-tracker'
import {
  dispatchQueuedReplayWireSync,
  registerClientLspEventSubscriber
} from './lsp-document-wire-send-queue'
import { LspHostEventStreamManager } from './lsp-host-event-stream-manager'
import { LspHostRecoveryCoordinator } from './lsp-host-recovery-coordinator'
import {
  hostRouteKey,
  LspOpenDocumentRegistry,
  makeTrackedLspDocumentKey
} from './lsp-open-document-registry'
import {
  createPerServerSyncCapabilityAccessors,
  createWireDocumentSyncDispatcher,
  executeClientDocumentSync,
  executeClientEnsureSession,
  executeTargetedClientRequest,
  trackClientOpenDocument,
  untrackClientOpenDocument
} from './lsp-runtime-client-sync-flow'
import type {
  LspEventListener,
  LspEventSubscribeOptions,
  LspRuntimeClient,
  LspRuntimeClientOptions
} from './lsp-runtime-client-types'
import {
  broadcastClientPushEvent,
  notifyFencedReconnectedListeners,
  peekClientStaleSaveSupport,
  peekRouteSupportsPersistentControlLeases,
  resetInvalidatedClientHostCaches
} from './lsp-stale-save-capability'
import {
  callAndUpsertHostSessions,
  disposeRuntimeClientResources,
  LspSessionStateStore
} from './lsp-session-state-store'

export type * from './lsp-runtime-client-types'
export {
  bridgeLspCancellation,
  HostRouteUnverifiableError,
  hostRouteKey,
  makeTrackedLspDocumentKey,
  sessionSupportsLspRequestMethod
}

export const LOCAL_LSP_HOST_ROUTE: HostRoute = {
  target: { kind: 'local' },
  at: LOCAL_EXECUTION_HOST_ID
}

export function createLspRuntimeClient(options: LspRuntimeClientOptions = {}): LspRuntimeClient {
  const openDocuments = new LspOpenDocumentRegistry()
  const sessionStore = new LspSessionStateStore()
  const sendQueue = createClientDocumentSendQueue()
  const eventListeners = new Set<{ hostKey: string | null; listener: LspEventListener }>()
  const reconnectedListeners = new Set<(route: HostRoute) => void>()
  const observedSessionReceiptHosts = new Set<string>()
  const observedLegacyBatchHosts = new Set<string>()
  const perServerCap = createPerServerSyncCapabilityAccessors(
    observedLegacyBatchHosts,
    options.supportsPerServerDocumentSync
  )
  const call = <TResult>(
    route: HostRoute,
    method: string,
    params: unknown,
    callOptions?: LspRequestCallOptions
  ): Promise<TResult> =>
    callFencedLspHostRoute<TResult>(route, method, params, callOptions, options.callHostRoute)
  const syncTracker = new LspDocumentSyncTracker({
    openDocuments,
    sessionStore,
    callAwaitDocumentSync: (
      route: HostRoute,
      awaitParams: Parameters<LspRuntimeClient['syncDocument']>[1],
      signal: AbortSignal,
      timeoutMs: number
    ) => call<LspSyncDocumentResult>(route, 'lsp.syncDocument', awaitParams, { signal, timeoutMs }),
    peekPerServerDocumentSync: perServerCap.peek,
    resolvePerServerDocumentSyncOutcome: perServerCap.resolveOutcome
  })

  const dispatchWireSync = createWireDocumentSyncDispatcher({
    call,
    observedSessionReceiptHosts,
    observedLegacyBatchHosts,
    supportsPerServerDocumentSync: options.supportsPerServerDocumentSync
  })

  let streamManager: LspHostEventStreamManager | null = null
  const ensureWatchedStream = (route: HostRoute): Promise<void> => {
    recoveryCoordinator.ensureHostWatched(route)
    return streamManager ? streamManager.ensureStream(route) : Promise.resolve()
  }

  const recoveryCoordinator = new LspHostRecoveryCoordinator({
    openDocuments,
    sessionStore,
    syncTracker,
    ensureEventStream: (route) => streamManager?.ensureStream(route) ?? Promise.resolve(),
    sendSync: (route, syncParams, callOptions) =>
      dispatchQueuedReplayWireSync({
        sendQueue,
        openDocuments,
        dispatchWireSync,
        route,
        params: syncParams,
        callOptions,
        replayGuard: callOptions?.replayGuard
      }),
    fetchStatusList: (route, callOptions) =>
      call<LspStatusListResult>(route, 'lsp.statusList', {}, callOptions),
    onResyncError: options.onResyncError,
    onHostReconnected: (route) => notifyFencedReconnectedListeners(route, reconnectedListeners),
    onHostInvalidated: (hostKey, route) =>
      resetInvalidatedClientHostCaches({
        hostKey,
        route,
        sessionStore,
        openDocuments,
        syncTracker,
        observedSessionReceiptHosts,
        observedLegacyBatchHosts
      })
  })

  streamManager = new LspHostEventStreamManager({
    subscribe: options.subscribeRuntimeRpc,
    initialReconnectDelayMs: options.initialReconnectDelayMs,
    maxReconnectDelayMs: options.maxReconnectDelayMs,
    onPushEvent: (route, hostKey, event) =>
      broadcastClientPushEvent({
        route,
        hostKey,
        event,
        sessionStore,
        syncTracker,
        eventListeners
      }),
    onStreamReconnecting: (hostKey) => recoveryCoordinator.onEventStreamReconnecting(hostKey),
    onReconnected: (route, hostKey, fence) =>
      recoveryCoordinator.onEventStreamReconnected(route, hostKey, fence),
    onHostFenceInvalidated: (hostKey) => recoveryCoordinator.invalidateHost(hostKey)
  })
  const sharedSyncDeps = { openDocuments, sessionStore, syncTracker, recoveryCoordinator }

  const subscribeEvents = (
    listener: LspEventListener,
    subscribeOptions?: LspEventSubscribeOptions
  ): (() => void) =>
    registerClientLspEventSubscriber({
      eventListeners,
      listener,
      subscribeOptions,
      ensureWatchedAndStreamed: (route) => void ensureWatchedStream(route).catch(() => undefined)
    })

  return {
    ensureSession: (route, params, callOptions) =>
      executeClientEnsureSession({
        call,
        recoveryCoordinator,
        sessionStore,
        route,
        params,
        callOptions
      }),
    syncDocument: (route, params, syncOptions) =>
      executeClientDocumentSync({
        ...sharedSyncDeps,
        route,
        params,
        syncOptions,
        sendQueue,
        dispatchWireSync,
        supportsStaleSaveVersion: options.supportsStaleSaveVersion
      }),
    request: (route, params, callOptions) =>
      executeTargetedClientRequest({
        call,
        syncTracker,
        peekPerServerSync: perServerCap.peek,
        resolvePerServerSyncOutcome: perServerCap.resolveOutcome,
        route,
        params,
        callOptions
      }),
    notify: (route, params) => call<LspNotifyResult>(route, 'lsp.notify', params),
    applyWorkspaceEdit: (route, params) =>
      call<LspApplyWorkspaceEditResult>(route, 'lsp.applyWorkspaceEdit', params),
    restartSession: (route, params, callOptions) =>
      callAndUpsertHostSessions({
        route,
        sessionStore,
        invoke: () =>
          call<LspRestartSessionResult>(route, 'lsp.restartSession', params, callOptions),
        extractSessions: (r) => r.restartedSessions
      }),
    statusList: (route, params = {}) =>
      callAndUpsertHostSessions({
        route,
        sessionStore,
        invoke: () => call<LspStatusListResult>(route, 'lsp.statusList', params),
        extractSessions: (r) => r.sessions
      }),
    readExternalDefinition: (route, params, callOptions) =>
      call<LspReadExternalDefinitionResult>(
        route,
        'lsp.readExternalDefinition',
        params,
        callOptions
      ),
    mintDocumentLeaseGeneration: () => openDocuments.mintLeaseGeneration(),
    getOpenDocumentGeneration: (route, documentUri) =>
      openDocuments.getOpenGeneration(route, documentUri),
    trackOpenDocument: (route, entry, opts) =>
      trackClientOpenDocument({
        ...sharedSyncDeps,
        route,
        entry,
        leaseGeneration: opts?.leaseGeneration
      }),
    untrackOpenDocument: (route, documentUri, opts) =>
      untrackClientOpenDocument({
        ...sharedSyncDeps,
        route,
        documentUri,
        leaseGeneration: opts?.leaseGeneration
      }),
    getTrackedOpenDocuments: (route) => openDocuments.getForHost(hostRouteKey(route)),
    getDocumentSyncSnapshot: (route, documentUri) => syncTracker.getSnapshot(route, documentUri),
    onDocumentSyncChange: (listener, subscribeOptions) =>
      syncTracker.onDocumentSyncChange(listener, subscribeOptions?.route),
    awaitDocumentReady: (params) => {
      recoveryCoordinator.ensureHostWatched(params.route)
      return syncTracker.awaitDocumentReady(params)
    },
    resyncTrackedDocument: (route, documentUri, resyncOptions) =>
      recoveryCoordinator.resyncTrackedDocument(route, documentUri, resyncOptions),
    ensureEventStream: ensureWatchedStream,
    disconnectEventStream: (route) => void streamManager?.disconnectStream(route),
    subscribeEvents,
    onDiagnostics: (cb, opts) =>
      subscribeEvents((e, r) => e.type === 'diagnostics' && cb(e, r), opts),
    onSessionStatus: (cb, opts) =>
      subscribeEvents((e, r) => e.type === 'sessionStatus' && cb(e, r), opts),
    onProgress: (cb, opts) => subscribeEvents((e, r) => e.type === 'progress' && cb(e, r), opts),
    onCapabilitiesChanged: (cb, opts) =>
      subscribeEvents((e, r) => e.type === 'capabilitiesChanged' && cb(e, r), opts),
    onRefresh: (cb, opts) => subscribeEvents((e, r) => e.type === 'refresh' && cb(e, r), opts),
    onLogMessage: (cb, opts) =>
      subscribeEvents((e, r) => e.type === 'logMessage' && cb(e, r), opts),
    getSessionsForScope: (scope) => sessionStore.getSessionsForScope(scope),
    subscribeSessions: (listener) => sessionStore.subscribeSessions(listener),
    onHostReconnected: (listener) => {
      reconnectedListeners.add(listener)
      return () => void reconnectedListeners.delete(listener)
    },
    supportsStaleSaveVersion: (route) =>
      peekClientStaleSaveSupport(route, options.supportsStaleSaveVersion),
    supportsPerServerDocumentSync: perServerCap.peek,
    supportsPersistentControlLeases: (route) => peekRouteSupportsPersistentControlLeases(route),
    isHostRecovering: (route) => recoveryCoordinator.isHostRecovering(route),
    dispose: () =>
      disposeRuntimeClientResources({
        ...sharedSyncDeps,
        streamManager,
        sendQueue,
        eventListeners,
        reconnectedListeners,
        observedSessionReceiptHosts,
        observedLegacyBatchHosts
      })
  }
}

let sharedClient: LspRuntimeClient | null = null

export function getLspRuntimeClient(): LspRuntimeClient {
  sharedClient ??= createLspRuntimeClient()
  return sharedClient
}

export function resetLspRuntimeClientForTesting(): void {
  sharedClient?.dispose()
  sharedClient = null
}
