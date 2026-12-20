import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import type {
  LspApplyWorkspaceEditResult,
  LspEnsureSessionResult,
  LspNotifyResult,
  LspReadExternalDefinitionResult,
  LspRequestResult,
  LspRestartSessionResult,
  LspServerPushEvent,
  LspStatusListResult,
  LspSyncDocumentResult
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { HostRouteUnverifiableError } from '../rpc/calls/host-route-call'
import {
  captureHostIdentityFence,
  isHostIdentityContinued,
  isHostIdentityFenceCurrent,
  type HostIdentityFence
} from '../rpc/environment-revisions/host-identity-fence'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import {
  bridgeLspCancellation,
  callFencedLspHostRoute,
  type LspAbortBridge,
  type LspCancellationToken,
  type LspHostRouteCaller,
  type LspRequestCallOptions
} from './lsp-cancellation-bridge'
import {
  LspHostEventStreamManager,
  type LspStreamSubscriber
} from './lsp-host-event-stream-manager'
import {
  hostRouteKey,
  LspOpenDocumentRegistry,
  type LspOpenDocumentRegistration,
  type LspSyncDocumentCallOptions
} from './lsp-open-document-registry'
import type {
  LspEventListener,
  LspEventSubscribeOptions,
  LspRuntimeClient,
  LspRuntimeClientOptions
} from './lsp-runtime-client-types'
import {
  peekClientStaleSaveSupport,
  recordAndGateLspDocumentSync
} from './lsp-stale-save-capability'
import {
  LspSessionStateStore,
  type LspCapabilitiesChangedPushEvent,
  type LspDiagnosticsPushEvent,
  type LspLogMessagePushEvent,
  type LspProgressPushEvent,
  type LspRefreshPushEvent,
  type LspSessionScopeFilter,
  type LspSessionStatusPushEvent
} from './lsp-session-state-store'

export {
  bridgeLspCancellation,
  HostRouteUnverifiableError,
  hostRouteKey,
  type LspAbortBridge,
  type LspCancellationToken,
  type LspCapabilitiesChangedPushEvent,
  type LspDiagnosticsPushEvent,
  type LspEventListener,
  type LspEventSubscribeOptions,
  type LspHostRouteCaller,
  type LspLogMessagePushEvent,
  type LspOpenDocumentRegistration,
  type LspProgressPushEvent,
  type LspRefreshPushEvent,
  type LspRequestCallOptions,
  type LspRuntimeClient,
  type LspRuntimeClientOptions,
  type LspSessionScopeFilter,
  type LspSessionStatusPushEvent,
  type LspStreamSubscriber,
  type LspSyncDocumentCallOptions
}

export const LOCAL_LSP_HOST_ROUTE: HostRoute = {
  target: { kind: 'local' },
  at: LOCAL_EXECUTION_HOST_ID
}

type RegisteredEventListener = {
  hostKey: string | null
  listener: LspEventListener
}

export function createLspRuntimeClient(options: LspRuntimeClientOptions = {}): LspRuntimeClient {
  const openDocuments = new LspOpenDocumentRegistry()
  const sessionStore = new LspSessionStateStore()
  const eventListeners = new Set<RegisteredEventListener>()
  const reconnectedListeners = new Set<(route: HostRoute) => void>()

  const call = <TResult>(
    route: HostRoute,
    method: string,
    params: unknown,
    callOptions?: LspRequestCallOptions
  ): Promise<TResult> =>
    callFencedLspHostRoute<TResult>(route, method, params, callOptions, options.callHostRoute)

  const emitPushEvent = (route: HostRoute, hostKey: string, event: LspServerPushEvent): void => {
    sessionStore.applyPushEvent(hostKey, event)
    for (const entry of Array.from(eventListeners)) {
      if (entry.hostKey === null || entry.hostKey === hostKey) {
        entry.listener(event, route)
      }
    }
  }

  const replayOpenDocuments = async (
    route: HostRoute,
    hostKey: string,
    fence: HostIdentityFence
  ): Promise<void> => {
    if (!isHostIdentityFenceCurrent(fence)) {
      return
    }
    const entries = openDocuments.getForHost(hostKey)
    for (const entry of entries) {
      if (!isHostIdentityFenceCurrent(fence)) {
        return
      }
      const replayParams = openDocuments.buildReplayOpenParams(entry)
      try {
        await call<LspSyncDocumentResult>(route, 'lsp.syncDocument', replayParams)
      } catch (error) {
        if (!isHostIdentityFenceCurrent(fence)) {
          return
        }
        options.onResyncError?.(route, entry.documentUri, error)
      }
    }
    for (const listener of Array.from(reconnectedListeners)) {
      if (!isHostIdentityFenceCurrent(fence)) {
        return
      }
      listener(route)
    }
  }

  const streamManager = new LspHostEventStreamManager({
    subscribe: options.subscribeRuntimeRpc,
    initialReconnectDelayMs: options.initialReconnectDelayMs,
    maxReconnectDelayMs: options.maxReconnectDelayMs,
    onPushEvent: emitPushEvent,
    onStreamReconnecting: (hostKey) => {
      sessionStore.clearHost(hostKey)
    },
    onReconnected: replayOpenDocuments,
    onHostFenceInvalidated: (hostKey) => {
      sessionStore.clearHost(hostKey)
      openDocuments.clearHost(hostKey)
    }
  })

  const subscribeEvents = (
    listener: LspEventListener,
    subscribeOptions?: LspEventSubscribeOptions
  ): (() => void) => {
    const hostKey = subscribeOptions?.route ? hostRouteKey(subscribeOptions.route) : null
    const entry: RegisteredEventListener = { hostKey, listener }
    eventListeners.add(entry)
    if (subscribeOptions?.route) {
      void streamManager.ensureStream(subscribeOptions.route).catch(() => undefined)
    }
    return () => {
      eventListeners.delete(entry)
    }
  }

  return {
    async ensureSession(route, params, callOptions) {
      try {
        const result = await call<LspEnsureSessionResult>(
          route,
          'lsp.ensureSession',
          params,
          callOptions
        )
        sessionStore.upsertSessions(hostRouteKey(route), result.sessions)
        return result
      } catch (error) {
        if (
          !(error instanceof HostRouteUnverifiableError) &&
          !callOptions?.signal?.aborted &&
          !callOptions?.token?.isCancellationRequested
        ) {
          void call<LspStatusListResult>(route, 'lsp.statusList', {
            ...(params.worktree ? { worktree: params.worktree } : {}),
            ...(params.folderPath ? { folderPath: params.folderPath } : {}),
            filePath: params.filePath
          })
            .then((snapshot) => {
              sessionStore.upsertSessions(hostRouteKey(route), snapshot.sessions)
            })
            .catch(() => undefined)
        }
        throw error
      }
    },
    async syncDocument(route, params, syncOptions) {
      const fence = captureHostIdentityFence(route)
      const shouldSend = await recordAndGateLspDocumentSync({
        openDocuments,
        route,
        syncParams: params,
        syncOptions,
        fence,
        customCheck: options.supportsStaleSaveVersion,
        onOpenOrClose: () => sessionStore.notifyExternalScopeChanged()
      })
      if (!shouldSend) {
        return { syncedSessions: [] }
      }
      try {
        return await call<LspSyncDocumentResult>(route, 'lsp.syncDocument', params)
      } catch (error) {
        if (params.syncKind === 'open' && !isHostIdentityContinued(fence)) {
          openDocuments.untrack(route, params.documentUri)
          sessionStore.notifyExternalScopeChanged()
        }
        throw error
      }
    },
    request: (route, params, callOptions) =>
      call<LspRequestResult>(route, 'lsp.request', params, callOptions),
    notify: (route, params) => call<LspNotifyResult>(route, 'lsp.notify', params),
    applyWorkspaceEdit: (route, params) =>
      call<LspApplyWorkspaceEditResult>(route, 'lsp.applyWorkspaceEdit', params),
    async restartSession(route, params, callOptions) {
      const result = await call<LspRestartSessionResult>(
        route,
        'lsp.restartSession',
        params,
        callOptions
      )
      sessionStore.upsertSessions(hostRouteKey(route), result.restartedSessions)
      return result
    },
    async statusList(route, params = {}) {
      const result = await call<LspStatusListResult>(route, 'lsp.statusList', params)
      sessionStore.upsertSessions(hostRouteKey(route), result.sessions)
      return result
    },
    readExternalDefinition: (route, params, callOptions) =>
      call<LspReadExternalDefinitionResult>(
        route,
        'lsp.readExternalDefinition',
        params,
        callOptions
      ),
    trackOpenDocument: (route, entry) => {
      openDocuments.trackOpen(route, entry)
      sessionStore.notifyExternalScopeChanged()
    },
    untrackOpenDocument: (route, documentUri) => {
      openDocuments.untrack(route, documentUri)
      sessionStore.notifyExternalScopeChanged()
    },
    getTrackedOpenDocuments: (route) => openDocuments.getForHost(hostRouteKey(route)),
    ensureEventStream: (route) => streamManager.ensureStream(route),
    disconnectEventStream: (route) => streamManager.disconnectStream(route),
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
      return () => {
        reconnectedListeners.delete(listener)
      }
    },
    supportsStaleSaveVersion: (route) =>
      peekClientStaleSaveSupport(route, options.supportsStaleSaveVersion),
    dispose: () => {
      streamManager.dispose()
      eventListeners.clear()
      reconnectedListeners.clear()
      openDocuments.clear()
      sessionStore.clear()
    }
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
