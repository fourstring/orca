import type {
  LspExpectedServerDocumentStamp,
  LspSessionLifecycleState,
  LspSessionStatusSnapshot,
  LspSyncDocumentParams,
  LspSyncDocumentResult
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { createRuntimeRpcAbortError } from '../rpc/calls/abortable-runtime-environment-call'
import { HostRouteUnverifiableError } from '../rpc/calls/host-route-call'
import {
  captureHostIdentityFence,
  isHostIdentityContinued,
  isHostIdentityFenceCurrent,
  type HostIdentityFence
} from '../rpc/environment-revisions/host-identity-fence'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import type { LspCancellationToken, LspRequestCallOptions } from './lsp-cancellation-bridge'
import type { MutableHostRecoveryState } from './lsp-control-connection-watcher'
import {
  makeTrackedLspDocumentKey,
  type LspOpenDocumentRegistry
} from './lsp-open-document-registry'
import type { LspSessionStateStore } from './lsp-session-state-store'
import type { FreshSyncedDocStamp } from './lsp-single-document-resync'

export type LspDocumentSyncTrackerDeps = {
  openDocuments: LspOpenDocumentRegistry
  sessionStore: LspSessionStateStore
  callAwaitDocumentSync: (
    route: HostRoute,
    params: LspSyncDocumentParams,
    signal: AbortSignal,
    timeoutMs: number
  ) => Promise<LspSyncDocumentResult>
  peekPerServerDocumentSync?: (route: HostRoute) => boolean | null
  resolvePerServerDocumentSyncOutcome?: (
    route: HostRoute
  ) => Promise<'supported' | 'unsupported' | 'probe_failed'>
}

export type LspDocumentSyncPrecision = 'exact-content' | 'legacy-batch'

export type SentServerStampExpectation = LspExpectedServerDocumentStamp & {
  leaseGeneration: number
  targetVersion: number
}

export type RequestStampPlan = {
  hasTrackedEntry: boolean
  hasAuthoritativeReceipt: boolean
  receivedExactServerReceipt: boolean
  hasConfirmedWithoutStamp: boolean
  precision: LspDocumentSyncPrecision | null
  expectations: SentServerStampExpectation[]
  unconfirmedExactServers: { serverId: string; sessionKey: string }[]
}

export type LspDocumentServerSyncState = {
  sessionKey: string
  serverId: string
  serviceGeneration: number
  liveBudgetResetGen?: number
  restartCount?: number
  state: LspSessionLifecycleState
  synced: boolean
  confirmedVersion?: number
  documentStamp?: string
  precision: LspDocumentSyncPrecision
}

export type LspDocumentSyncSnapshot = {
  route: HostRoute
  documentUri: string
  leaseGeneration: number
  targetVersion: number
  dirty: boolean
  hostRecovering: boolean
  fence: HostIdentityFence
  servers: readonly LspDocumentServerSyncState[]
}

export type LspDocumentSyncChangeReason =
  | 'server-synced'
  | 'session-ready'
  | 'server-invalidated'
  | 'version-changed'
  | 'lease-opened'
  | 'lease-closed'
  | 'host-recovering'
  | 'host-reconnected'
  | 'host-invalidated'

export type LspDocumentSyncChangeEvent = {
  route: HostRoute
  documentUri: string
  leaseGeneration: number | undefined
  version: number | undefined
  reason: LspDocumentSyncChangeReason
  changedServerIds: readonly string[]
  snapshot: LspDocumentSyncSnapshot | null
}

export type LspReadyDocumentSession = {
  sessionKey: string
  serverId: string
  serviceGeneration: number
  state: 'indexing' | 'ready'
  confirmedVersion: number
  documentStamp?: string
  precision: LspDocumentSyncPrecision
  session: LspSessionStatusSnapshot
}

export type LspResyncTrackedDocumentOptions = {
  leaseGeneration: number
  expectedVersion: number
  signal?: AbortSignal
}

export type LspAwaitDocumentReadyParams = {
  route: HostRoute
  worktree?: string
  folderPath?: string
  filePath: string
  languageId: string
  documentUri: string
  isShadowDocument?: boolean
  expectedVersion?: number
  expectedLeaseGeneration?: number
  method?: string
  serverId?: string
  requireReadyState?: boolean
  token?: LspCancellationToken
  signal?: AbortSignal
  timeoutMs?: number
}

export type LspAwaitDocumentReadyCancelReason =
  | 'token_cancelled'
  | 'signal_aborted'
  | 'version_superseded'
  | 'lease_closed'
  | 'client_disposed'

export type LspAwaitDocumentReadyUnavailableReason =
  | 'timeout'
  | 'untracked_document'
  | 'no_matching_sessions'
  | 'method_unsupported'
  | 'host_identity_changed'
  | 'session_error'
  | 'sync_unconfirmed'

export type LspAwaitDocumentReadyResult =
  | {
      status: 'ready'
      leaseGeneration: number
      version: number
      fence: HostIdentityFence
      readySessions: readonly LspReadyDocumentSession[]
      pendingServerIds: readonly string[]
    }
  | { status: 'cancelled'; reason: LspAwaitDocumentReadyCancelReason }
  | { status: 'unavailable'; reason: LspAwaitDocumentReadyUnavailableReason }

export function inferServerIdFromSessionKey(sessionKey: string): string {
  if (sessionKey.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(sessionKey)
      if (Array.isArray(parsed) && typeof parsed[2] === 'string') {
        return parsed[2]
      }
    } catch {
      // Fall back to pipe delimiter below.
    }
  }
  const lastPipe = sessionKey.lastIndexOf('|')
  return lastPipe !== -1 ? sessionKey.slice(lastPipe + 1) : sessionKey
}

export function raceWithAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise
  }
  if (signal.aborted) {
    void promise.catch(() => undefined)
    return Promise.reject(createRuntimeRpcAbortError())
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      void promise.catch(() => undefined)
      reject(createRuntimeRpcAbortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort)
        resolve(val)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      }
    )
  })
}

export function didSyncResultConfirmVersion(
  result: LspSyncDocumentResult,
  sentVersion: number
): boolean {
  if (result.sessionReceipts) {
    const activeReceipts = result.sessionReceipts.filter(
      (r) => r.state !== 'error' && r.state !== 'stopped'
    )
    return (
      activeReceipts.length > 0 &&
      activeReceipts.every((r) => r.synced && r.confirmedClientVersion === sentVersion)
    )
  }
  return result.syncedSessions.length > 0
}

export function hasMatchedSessionSyncReceipt(result: LspSyncDocumentResult): boolean {
  if (result.sessionReceipts) {
    return result.sessionReceipts.some((r) => r.state !== 'error' && r.state !== 'stopped')
  }
  return result.syncedSessions.length > 0
}

export function assertPreSendSyncViable(callOptions: LspRequestCallOptions | undefined): void {
  if (callOptions?.preSendSignal?.aborted || callOptions?.signal?.aborted) {
    throw createRuntimeRpcAbortError()
  }
  if (callOptions?.expectedFence && !isHostIdentityFenceCurrent(callOptions.expectedFence)) {
    throw new HostRouteUnverifiableError('lsp.syncDocument')
  }
}

export function optionalDocScopeFields(p: {
  worktree?: string
  folderPath?: string
  isShadowDocument?: boolean
}) {
  return {
    ...(p.worktree ? { worktree: p.worktree } : {}),
    ...(p.folderPath ? { folderPath: p.folderPath } : {}),
    ...(p.isShadowDocument !== undefined ? { isShadowDocument: p.isShadowDocument } : {})
  }
}

export function recordConfirmedCoordinatorStamp(params: {
  state: MutableHostRecoveryState
  freshSyncedEpochByDocKey: Map<string, FreshSyncedDocStamp>
  route: HostRoute
  documentUri: string
  gen: number
  version: number
  dirty?: boolean
  text?: string
  confirmed?: boolean
  fence: HostIdentityFence
}): void {
  const key = makeTrackedLspDocumentKey(params.route, params.documentUri)
  const stamp: FreshSyncedDocStamp = {
    gen: params.gen,
    version: params.version,
    ...(params.dirty !== undefined ? { dirty: params.dirty } : {}),
    ...(params.text !== undefined ? { text: params.text } : {}),
    epoch: params.state.leaseDropEpoch,
    fence: params.fence
  }
  if (params.confirmed !== false) {
    params.freshSyncedEpochByDocKey.set(key, stamp)
  }
  params.state.dispatchedDocByKey.set(key, stamp)
  params.state.uncoveredDocKeys.delete(key)
  params.state.postRecoveryCatchUpByDocKey.delete(key)
}

export function applyCoordinatorLiveDocumentSync(params: {
  state: MutableHostRecoveryState
  freshSyncedEpochByDocKey: Map<string, FreshSyncedDocStamp>
  openDocuments: LspOpenDocumentRegistry
  route: HostRoute
  documentUri: string
  leaseGeneration: number
  sentVersion: number
  covered: boolean
  confirmed: boolean
}): void {
  const { state } = params
  state.hasCompletedInitialSync = true
  if (!isHostIdentityContinued(state.baselineFence)) {
    return
  }
  const docKey = makeTrackedLspDocumentKey(params.route, params.documentUri)
  if (!params.covered) {
    state.uncoveredDocKeys.add(docKey)
    state.dispatchedDocByKey.delete(docKey)
    params.freshSyncedEpochByDocKey.delete(docKey)
    return
  }
  const doc = params.openDocuments.getDocument(params.route, params.documentUri)
  if (doc && doc.version === params.sentVersion) {
    recordConfirmedCoordinatorStamp({
      state,
      freshSyncedEpochByDocKey: params.freshSyncedEpochByDocKey,
      route: params.route,
      documentUri: params.documentUri,
      gen: params.leaseGeneration,
      version: params.sentVersion,
      dirty: Boolean(doc.dirty),
      text: doc.getText ? doc.getText() : doc.text,
      confirmed: params.confirmed,
      fence: captureHostIdentityFence(params.route)
    })
  }
}
