import { LspDocumentSyncTracker } from '../../../../runtime/lsp/lsp-document-sync-tracker'
import { LspOpenDocumentRegistry } from '../../../../runtime/lsp/lsp-open-document-registry'
import {
  hostRouteKey,
  LOCAL_LSP_HOST_ROUTE,
  type LspRuntimeClient
} from '../../../../runtime/lsp/lsp-runtime-client'
import { LspSessionStateStore } from '../../../../runtime/lsp/lsp-session-state-store'
import { captureHostIdentityFence } from '../../../../runtime/rpc/environment-revisions/host-identity-fence'
import type { HostRoute } from '../../../../runtime/rpc/targets/runtime-client-target'
import type { LspSessionStatusSnapshot } from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'

export function makeTestLspSession(
  serverId: string,
  languageIds: string[],
  capabilities?: Record<string, unknown>,
  state: LspSessionStatusSnapshot['state'] = 'ready'
): LspSessionStatusSnapshot {
  return {
    sessionKey: `local|/repo|${serverId}`,
    serverId,
    displayName: serverId,
    languageIds,
    state,
    projectRoot: '/repo',
    executionHostId: 'local',
    trustedWorkspace: true,
    ...(capabilities ? { capabilities } : {})
  }
}

type FixtureClient = Omit<
  LspRuntimeClient,
  | 'mintDocumentLeaseGeneration'
  | 'getOpenDocumentGeneration'
  | 'trackOpenDocument'
  | 'untrackOpenDocument'
  | 'getTrackedOpenDocuments'
  | 'getDocumentSyncSnapshot'
  | 'awaitDocumentReady'
  | 'onDocumentSyncChange'
  | 'resyncTrackedDocument'
>

export function fixtureDocumentStamp(leaseGeneration: number, version: number): string {
  return `fixture-${leaseGeneration}-${version}`
}

export function withFixtureLspDocuments(
  fixture: FixtureClient,
  rejectFirstOpen = false,
  publish?: LspRuntimeClient['syncDocument']
): LspRuntimeClient {
  const openDocuments = new LspOpenDocumentRegistry()
  const sessionStore = new LspSessionStateStore()
  const tracker = new LspDocumentSyncTracker({
    openDocuments,
    sessionStore,
    peekPerServerDocumentSync: () => false,
    resolvePerServerDocumentSyncOutcome: async () => 'unsupported',
    callAwaitDocumentSync: async () => ({ syncedSessions: [] })
  })
  const confirm = (
    route: HostRoute,
    documentUri: string,
    leaseGeneration: number,
    isOpen?: boolean
  ): void => {
    const doc = openDocuments.getDocument(route, documentUri)
    if (!doc) {
      return
    }
    const sessions = fixture
      .getSessionsForScope({
        route,
        filePath: doc.filePath,
        skipProjectRootContainment: doc.isShadowDocument,
        languageId: doc.languageId
      })
      .filter((session) => session.state === 'indexing' || session.state === 'ready')
    sessionStore.replaceHostSessions(hostRouteKey(route), fixture.getSessionsForScope({ route }))
    if (isOpen !== undefined) {
      tracker.noteDocumentRegistered({
        route,
        documentUri,
        leaseGeneration,
        version: doc.version,
        fence: captureHostIdentityFence(route),
        isOpen
      })
      if (isOpen && rejectFirstOpen) {
        rejectFirstOpen = false
        throw new Error('transient disconnect')
      }
    }
    tracker.recordSyncResult({
      route,
      documentUri,
      leaseGeneration,
      sentVersion: doc.version,
      result: {
        syncedSessions: sessions.map((session) => session.sessionKey),
        sessionReceipts:
          fixture.supportsPerServerDocumentSync?.(route) === false
            ? undefined
            : sessions.map((session) => ({
                sessionKey: session.sessionKey,
                serverId: session.serverId,
                serviceGeneration: session.serviceGeneration ?? 1,
                documentStamp: fixtureDocumentStamp(leaseGeneration, doc.version),
                state: session.state,
                synced: true,
                confirmedClientVersion: doc.version,
                session
              }))
      }
    })
  }
  const unsubscribe = fixture.subscribeSessions(() => {
    sessionStore.replaceHostSessions(
      hostRouteKey(LOCAL_LSP_HOST_ROUTE),
      fixture.getSessionsForScope()
    )
  })
  const unsubscribeEvents = fixture.subscribeEvents((event, route) => {
    tracker.handlePushEvent(route, hostRouteKey(route), event)
  })
  return {
    ...fixture,
    mintDocumentLeaseGeneration: () => openDocuments.mintLeaseGeneration(),
    getOpenDocumentGeneration: (route, uri) => openDocuments.getOpenGeneration(route, uri),
    getTrackedOpenDocuments: (route) => openDocuments.getForHost(hostRouteKey(route)),
    trackOpenDocument: (route, doc, options) => {
      const opened = openDocuments.trackOpen(route, doc, options?.leaseGeneration)
      if (opened.accepted) {
        confirm(route, doc.documentUri, opened.leaseGeneration, true)
      }
      return opened.leaseGeneration
    },
    untrackOpenDocument: (route, uri, options) => {
      if (openDocuments.untrack(route, uri, options?.leaseGeneration)) {
        tracker.noteDocumentClosed(route, uri, options?.leaseGeneration)
      }
    },
    syncDocument: async (route, params, options) => {
      const recorded = openDocuments.recordSync(route, params, options)
      if (!recorded.accepted) {
        return { syncedSessions: [] }
      }
      if (params.syncKind === 'close') {
        tracker.noteDocumentClosed(route, params.documentUri, options?.leaseGeneration)
      } else if (recorded.leaseGeneration !== undefined && params.syncKind !== 'save') {
        if (publish) {
          const { leaseGeneration } = recorded
          const { documentUri, version = 0 } = params
          tracker.noteDocumentRegistered({
            route,
            documentUri,
            leaseGeneration,
            version,
            fence: captureHostIdentityFence(route),
            isOpen: params.syncKind === 'open'
          })
          const result = await publish(route, params, options)
          tracker.recordSyncResult({
            route,
            documentUri,
            leaseGeneration,
            sentVersion: version,
            result
          })
          return result
        }
        confirm(route, params.documentUri, recorded.leaseGeneration, params.syncKind === 'open')
      }
      return fixture.syncDocument(route, params, options)
    },
    resyncTrackedDocument: async (route, uri, { leaseGeneration, expectedVersion, signal }) => {
      if (
        signal?.aborted ||
        openDocuments.getOpenGeneration(route, uri) !== leaseGeneration ||
        openDocuments.getDocument(route, uri)?.version !== expectedVersion
      ) {
        return
      }
      confirm(route, uri, leaseGeneration)
    },
    getDocumentSyncSnapshot: (route, uri) => tracker.getSnapshot(route, uri),
    onDiagnostics: (listener, options) =>
      fixture.onDiagnostics((event, route) => {
        const lease = openDocuments.getOpenGeneration(route, event.documentUri)
        if (
          fixture.supportsPerServerDocumentSync?.(route) === false ||
          event.version === undefined ||
          lease === undefined ||
          event.serviceGeneration !== undefined ||
          event.documentStamp !== undefined
        ) {
          listener(event, route)
          return
        }
        listener(
          {
            ...event,
            serviceGeneration: 1,
            documentStamp: fixtureDocumentStamp(lease, event.version)
          },
          route
        )
      }, options),
    awaitDocumentReady: (params) => tracker.awaitDocumentReady(params),
    onDocumentSyncChange: (listener, options) =>
      tracker.onDocumentSyncChange(listener, options?.route),
    dispose: () => {
      unsubscribe()
      unsubscribeEvents()
      tracker.dispose()
      openDocuments.clear()
      sessionStore.clear()
      fixture.dispose()
    }
  }
}
