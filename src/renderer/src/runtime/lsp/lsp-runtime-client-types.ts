import type {
  LspApplyWorkspaceEditParams,
  LspApplyWorkspaceEditResult,
  LspEnsureSessionParams,
  LspEnsureSessionResult,
  LspNotifyParams,
  LspNotifyResult,
  LspReadExternalDefinitionParams,
  LspReadExternalDefinitionResult,
  LspRequestParams,
  LspRequestResult,
  LspRestartSessionParams,
  LspRestartSessionResult,
  LspServerPushEvent,
  LspSessionStatusSnapshot,
  LspStatusListParams,
  LspStatusListResult,
  LspSyncDocumentParams,
  LspSyncDocumentResult
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import type {
  LspAbortBridge,
  LspCancellationToken,
  LspHostRouteCaller,
  LspRequestCallOptions
} from './lsp-cancellation-bridge'
import type {
  LspAwaitDocumentReadyCancelReason,
  LspAwaitDocumentReadyParams,
  LspAwaitDocumentReadyResult,
  LspAwaitDocumentReadyUnavailableReason,
  LspDocumentServerSyncState,
  LspDocumentSyncChangeEvent,
  LspDocumentSyncChangeReason,
  LspDocumentSyncPrecision,
  LspDocumentSyncSnapshot,
  LspReadyDocumentSession,
  LspResyncTrackedDocumentOptions
} from './lsp-document-sync-tracker'
import type { LspStreamSubscriber } from './lsp-host-event-stream-manager'
import type {
  LspOpenDocumentRegistration,
  LspSyncDocumentCallOptions
} from './lsp-open-document-registry'
import type {
  LspCapabilitiesChangedPushEvent,
  LspDiagnosticsPushEvent,
  LspLogMessagePushEvent,
  LspProgressPushEvent,
  LspRefreshPushEvent,
  LspSessionScopeFilter,
  LspSessionStatusPushEvent
} from './lsp-session-state-store'

export type {
  LspAbortBridge,
  LspAwaitDocumentReadyCancelReason,
  LspAwaitDocumentReadyParams,
  LspAwaitDocumentReadyResult,
  LspAwaitDocumentReadyUnavailableReason,
  LspCancellationToken,
  LspCapabilitiesChangedPushEvent,
  LspDiagnosticsPushEvent,
  LspDocumentServerSyncState,
  LspDocumentSyncChangeEvent,
  LspDocumentSyncChangeReason,
  LspDocumentSyncPrecision,
  LspDocumentSyncSnapshot,
  LspHostRouteCaller,
  LspLogMessagePushEvent,
  LspOpenDocumentRegistration,
  LspProgressPushEvent,
  LspReadyDocumentSession,
  LspRefreshPushEvent,
  LspResyncTrackedDocumentOptions,
  LspRequestCallOptions,
  LspSessionScopeFilter,
  LspSessionStatusPushEvent,
  LspStreamSubscriber,
  LspSyncDocumentCallOptions
}

export type LspEventListener<TEvent extends LspServerPushEvent = LspServerPushEvent> = (
  event: TEvent,
  route: HostRoute
) => void

export type LspEventSubscribeOptions = {
  route?: HostRoute
}

export type LspRuntimeClientOptions = {
  callHostRoute?: LspHostRouteCaller
  subscribeRuntimeRpc?: LspStreamSubscriber
  initialReconnectDelayMs?: number
  maxReconnectDelayMs?: number
  onResyncError?: (route: HostRoute, documentUri: string, error: unknown) => void
  supportsStaleSaveVersion?: (route: HostRoute) => boolean | Promise<boolean>
  supportsPerServerDocumentSync?: (route: HostRoute) => boolean | Promise<boolean>
}

export type LspRuntimeClient = {
  ensureSession: (
    route: HostRoute,
    params: LspEnsureSessionParams,
    options?: LspRequestCallOptions
  ) => Promise<LspEnsureSessionResult>
  syncDocument: (
    route: HostRoute,
    params: LspSyncDocumentParams,
    options?: LspSyncDocumentCallOptions
  ) => Promise<LspSyncDocumentResult>
  request: (
    route: HostRoute,
    params: LspRequestParams,
    options?: LspRequestCallOptions
  ) => Promise<LspRequestResult>
  notify: (route: HostRoute, params: LspNotifyParams) => Promise<LspNotifyResult>
  applyWorkspaceEdit: (
    route: HostRoute,
    params: LspApplyWorkspaceEditParams
  ) => Promise<LspApplyWorkspaceEditResult>
  restartSession: (
    route: HostRoute,
    params: LspRestartSessionParams,
    options?: LspRequestCallOptions
  ) => Promise<LspRestartSessionResult>
  statusList: (route: HostRoute, params?: LspStatusListParams) => Promise<LspStatusListResult>
  readExternalDefinition: (
    route: HostRoute,
    params: LspReadExternalDefinitionParams,
    options?: LspRequestCallOptions
  ) => Promise<LspReadExternalDefinitionResult>
  /** Mints a monotonic client-side document mount/lease generation token. */
  mintDocumentLeaseGeneration: () => number
  /** Returns the currently tracked lease generation for `(route, documentUri)`, or `undefined` if closed. */
  getOpenDocumentGeneration: (route: HostRoute, documentUri: string) => number | undefined
  trackOpenDocument: (
    route: HostRoute,
    entry: LspOpenDocumentRegistration,
    options?: { leaseGeneration?: number }
  ) => number
  untrackOpenDocument: (
    route: HostRoute,
    documentUri: string,
    options?: { leaseGeneration?: number }
  ) => void
  getTrackedOpenDocuments: (route: HostRoute) => readonly LspOpenDocumentRegistration[]
  /** Current per-server sync/readiness snapshot for `(route, documentUri)`, or `null` if untracked. */
  getDocumentSyncSnapshot: (route: HostRoute, documentUri: string) => LspDocumentSyncSnapshot | null
  /** Subscribes to per-server sync confirmations, `indexing -> ready` upgrades, version advances, and invalidations. */
  onDocumentSyncChange: (
    listener: (event: LspDocumentSyncChangeEvent) => void,
    options?: LspEventSubscribeOptions
  ) => () => void
  /** Awaits at least one live, method-capable, content-confirmed server session for `(route, documentUri)`. */
  awaitDocumentReady: (params: LspAwaitDocumentReadyParams) => Promise<LspAwaitDocumentReadyResult>
  /** Replays a single already-tracked document without clearing its dirty or committedVersion state. */
  resyncTrackedDocument: (
    route: HostRoute,
    documentUri: string,
    options: LspResyncTrackedDocumentOptions
  ) => Promise<void>
  ensureEventStream: (route: HostRoute) => Promise<void>
  disconnectEventStream: (route: HostRoute) => void
  subscribeEvents: (listener: LspEventListener, options?: LspEventSubscribeOptions) => () => void
  onDiagnostics: (
    listener: LspEventListener<LspDiagnosticsPushEvent>,
    options?: LspEventSubscribeOptions
  ) => () => void
  onSessionStatus: (
    listener: LspEventListener<LspSessionStatusPushEvent>,
    options?: LspEventSubscribeOptions
  ) => () => void
  onProgress: (
    listener: LspEventListener<LspProgressPushEvent>,
    options?: LspEventSubscribeOptions
  ) => () => void
  onCapabilitiesChanged: (
    listener: LspEventListener<LspCapabilitiesChangedPushEvent>,
    options?: LspEventSubscribeOptions
  ) => () => void
  onRefresh: (
    listener: LspEventListener<LspRefreshPushEvent>,
    options?: LspEventSubscribeOptions
  ) => () => void
  onLogMessage: (
    listener: LspEventListener<LspLogMessagePushEvent>,
    options?: LspEventSubscribeOptions
  ) => () => void
  getSessionsForScope: (scope?: LspSessionScopeFilter) => readonly LspSessionStatusSnapshot[]
  subscribeSessions: (listener: () => void) => () => void
  onHostReconnected?: (listener: (route: HostRoute) => void) => () => void
  /** Cached verdict for whether `route` enforces `savedVersion` on stale saves; null when unprobed. */
  supportsStaleSaveVersion?: (route: HostRoute) => boolean | null
  /** Cached verdict for whether `route` supports `lsp.perServerDocumentSync.v1`; null when unprobed. */
  supportsPerServerDocumentSync?: (route: HostRoute) => boolean | null
  /** Cached verdict for whether `route` keeps persistent shared control leases (`false` on legacy one-shot hosts). */
  supportsPersistentControlLeases?: (route: HostRoute) => boolean | null
  /** True while `route` is disconnected or replaying tracked documents during host recovery. */
  isHostRecovering?: (route: HostRoute) => boolean
  dispose: () => void
}
