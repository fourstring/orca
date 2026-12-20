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
import type { LspHostRouteCaller, LspRequestCallOptions } from './lsp-cancellation-bridge'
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
  trackOpenDocument: (route: HostRoute, entry: LspOpenDocumentRegistration) => void
  untrackOpenDocument: (route: HostRoute, documentUri: string) => void
  getTrackedOpenDocuments: (route: HostRoute) => readonly LspOpenDocumentRegistration[]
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
  dispose: () => void
}
