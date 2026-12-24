import type {
  LspStatusListResult,
  LspSyncDocumentParams,
  LspSyncDocumentResult
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  isHostIdentityContinued,
  type HostIdentityFence
} from '../rpc/environment-revisions/host-identity-fence'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import type { LspRequestCallOptions } from './lsp-cancellation-bridge'
import {
  applyCoordinatorLiveDocumentSync,
  createMutableHostRecoveryState,
  executeBoundedHostRecoveryPasses,
  handleCoordinatorControlConnected,
  type MutableHostRecoveryState
} from './lsp-control-connection-watcher'
import {
  abortHostInFlightWork,
  primeHostPendingPassDocs,
  resetHostEpochTracking,
  shouldRetryAfterHostRecoveryPass
} from './lsp-host-recovery-pass-runner'
import { advanceCoordinatorOnEventStreamReconnected } from './lsp-host-recovery-epoch-helpers'
import {
  clearSupersededRecoveryTargets,
  flushPostRecoveryCatchUpTargets
} from './lsp-host-recovery-tail-catchup'
import {
  isMutableHostDocAwaitingReplay,
  isMutableHostStateRecovering
} from './lsp-document-lease-coverage'
import {
  runCoordinatorTrackedDocResync,
  type LegacyPairSettlementContext
} from './lsp-legacy-open-save-pairing'
import { disposeCoordinatorHostMaps } from './lsp-legacy-open-save-state'
import type { LspDocumentSyncTracker } from './lsp-document-sync-tracker'
import {
  hostRouteKey,
  makeTrackedLspDocumentKey,
  type LspOpenDocumentRegistry
} from './lsp-open-document-registry'
import type { LspResyncTrackedDocumentOptions } from './lsp-runtime-client-types'
import type { LspSessionStateStore } from './lsp-session-state-store'
import {
  abortSupersededInFlightDocResyncs,
  clearInvalidatedCoordinatorHost,
  type FreshSyncedDocStamp,
  type InFlightDocResync
} from './lsp-single-document-resync'

type HostRecoveryCoordinatorDeps = {
  openDocuments: LspOpenDocumentRegistry
  sessionStore: LspSessionStateStore
  syncTracker: LspDocumentSyncTracker
  ensureEventStream: (route: HostRoute) => Promise<void>
  sendSync: (
    r: HostRoute,
    p: LspSyncDocumentParams,
    o?: LspRequestCallOptions
  ) => Promise<LspSyncDocumentResult>
  fetchStatusList: (r: HostRoute, o?: LspRequestCallOptions) => Promise<LspStatusListResult>
  onResyncError?: (route: HostRoute, documentUri: string, error: unknown) => void
  onHostReconnected: (route: HostRoute) => void
  onHostInvalidated: (hostKey: string, route?: HostRoute) => void
}

export class LspHostRecoveryCoordinator {
  private readonly hosts = new Map<string, MutableHostRecoveryState>()
  private readonly freshSyncedEpochByDocKey = new Map<string, FreshSyncedDocStamp>()
  private readonly inFlightDocResyncs = new Map<string, InFlightDocResync>()
  private disposed = false

  constructor(private readonly deps: HostRecoveryCoordinatorDeps) {}

  ensureHostWatched(route: HostRoute): MutableHostRecoveryState {
    const hostKey = hostRouteKey(route)
    const existing = this.hosts.get(hostKey)
    if (existing) {
      if (isHostIdentityContinued(existing.baselineFence)) {
        return existing
      }
      this.invalidateHost(hostKey, route)
    }
    const state = createMutableHostRecoveryState({
      hostKey,
      route,
      disposed: this.disposed,
      onControlDisconnected: (s) => this.handleControlDisconnected(s),
      onControlConnected: (s) => this.handleControlConnected(s)
    })
    this.hosts.set(hostKey, state)
    return state
  }

  noteLiveDocumentSynced(
    r: HostRoute,
    uri: string,
    gen: number,
    ver: number,
    cov: boolean,
    conf: boolean
  ): void {
    applyCoordinatorLiveDocumentSync({
      state: this.ensureHostWatched(r),
      freshSyncedEpochByDocKey: this.freshSyncedEpochByDocKey,
      openDocuments: this.deps.openDocuments,
      route: r,
      documentUri: uri,
      leaseGeneration: gen,
      sentVersion: ver,
      covered: cov,
      confirmed: conf
    })
  }

  isHostRecovering(route: HostRoute): boolean {
    return isMutableHostStateRecovering(this.hosts.get(hostRouteKey(route)), this.deps.syncTracker)
  }

  isDocAwaitingActiveHostReplay(route: HostRoute, documentUri: string): boolean {
    const state = this.hosts.get(hostRouteKey(route))
    return isMutableHostDocAwaitingReplay(
      state,
      this.deps.syncTracker,
      makeTrackedLspDocumentKey(route, documentUri)
    )
  }

  resyncTrackedDocument(
    route: HostRoute,
    documentUri: string,
    options: LspResyncTrackedDocumentOptions
  ): Promise<void> {
    const state = this.ensureHostWatched(route)
    return runCoordinatorTrackedDocResync({
      ctx: this.pairCtx(state),
      inFlightDocResyncs: this.inFlightDocResyncs,
      isDisposed: () => this.disposed,
      invalidateHost: () => this.invalidateHost(state.hostKey, route),
      sendSync: this.deps.sendSync,
      route,
      documentUri,
      options
    })
  }

  noteDocumentClosed(route: HostRoute, documentUri: string): void {
    const docKey = makeTrackedLspDocumentKey(route, documentUri)
    this.freshSyncedEpochByDocKey.delete(docKey)
    const state = this.hosts.get(hostRouteKey(route))
    state?.uncoveredDocKeys.delete(docKey)
    state?.pendingPassDocKeys.delete(docKey)
    state?.dispatchedDocByKey.delete(docKey)
    this.abortSupersededDocumentResync(route, documentUri)
  }

  abortSupersededDocumentResync(r: HostRoute, uri: string, gen?: number, ver?: number): void {
    clearSupersededRecoveryTargets(
      this.hosts.get(hostRouteKey(r)),
      makeTrackedLspDocumentKey(r, uri),
      gen,
      ver
    )
    abortSupersededInFlightDocResyncs(this.inFlightDocResyncs, r, uri, gen, ver)
  }

  withHostPairCtx<T>(
    r: HostRoute,
    watch: boolean,
    fn: (c: LegacyPairSettlementContext) => T
  ): T | undefined {
    if (this.disposed) {
      return undefined
    }
    const state = watch ? this.ensureHostWatched(r) : this.hosts.get(hostRouteKey(r))
    return state ? fn(this.pairCtx(state)) : undefined
  }

  onEventStreamReconnecting(hostKey: string): void {
    if (this.disposed) {
      return
    }
    const state = this.hosts.get(hostKey)
    if (state && !isHostIdentityContinued(state.baselineFence)) {
      this.invalidateHost(hostKey, state.route)
      return
    }
    if (state) {
      this.markStateRecovering(state)
    }
    this.deps.sessionStore.markHostStaleForReconnect(hostKey)
  }

  onEventStreamReconnected(r: HostRoute, hostKey: string, fence: HostIdentityFence): Promise<void> {
    const state = this.disposed ? null : this.ensureHostWatched(r)
    if (!state) {
      return Promise.resolve()
    }
    if (!isHostIdentityContinued(state.baselineFence) || !isHostIdentityContinued(fence)) {
      this.invalidateHost(hostKey, r)
      return Promise.resolve()
    }
    return advanceCoordinatorOnEventStreamReconnected({
      state,
      openDocuments: this.deps.openDocuments,
      inFlightDocResyncs: this.inFlightDocResyncs,
      syncTracker: this.deps.syncTracker,
      scheduleRecovery: (s) => this.scheduleRecovery(s)
    })
  }

  invalidateHost(hostKey: string, fallbackRoute?: HostRoute): void {
    clearInvalidatedCoordinatorHost({
      hostKey,
      fallbackRoute,
      hosts: this.hosts,
      inFlightDocResyncs: this.inFlightDocResyncs,
      freshSyncedEpochByDocKey: this.freshSyncedEpochByDocKey,
      onHostInvalidated: this.deps.onHostInvalidated
    })
  }

  dispose(): void {
    if (!this.disposed) {
      this.disposed = true
      disposeCoordinatorHostMaps({
        hosts: this.hosts,
        inFlightDocResyncs: this.inFlightDocResyncs,
        freshSyncedEpochByDocKey: this.freshSyncedEpochByDocKey
      })
    }
  }

  private verifyActiveState(state: MutableHostRecoveryState): boolean {
    if (
      !this.disposed &&
      this.hosts.get(state.hostKey) === state &&
      !isHostIdentityContinued(state.baselineFence)
    ) {
      this.invalidateHost(state.hostKey, state.route)
      return false
    }
    return !this.disposed && this.hosts.get(state.hostKey) === state
  }

  private handleControlDisconnected(state: MutableHostRecoveryState): void {
    if (!this.verifyActiveState(state)) {
      return
    }
    this.markStateRecovering(state)
    this.deps.sessionStore.markHostStaleForReconnect(state.hostKey)
  }

  private markStateRecovering(state: MutableHostRecoveryState): void {
    resetHostEpochTracking(state, true, this.deps.openDocuments)
    abortHostInFlightWork(state, this.inFlightDocResyncs)
    this.deps.syncTracker.markHostRecovering(state.route, state.hostKey)
  }

  private pairCtx(state: MutableHostRecoveryState): LegacyPairSettlementContext {
    return {
      state,
      freshSyncedEpochByDocKey: this.freshSyncedEpochByDocKey,
      openDocuments: this.deps.openDocuments,
      syncTracker: this.deps.syncTracker,
      isStateActive: () => !this.disposed && this.hosts.get(state.hostKey) === state,
      isHostRecovering: () => this.isHostRecovering(state.route),
      resyncTrackedDocument: (r, u, o) => this.resyncTrackedDocument(r, u, o),
      onResyncError: this.deps.onResyncError,
      onHostReconnected: this.deps.onHostReconnected
    }
  }

  private handleControlConnected(state: MutableHostRecoveryState): void {
    if (!this.verifyActiveState(state)) {
      return
    }
    handleCoordinatorControlConnected({
      ...this.deps,
      state,
      inFlightDocResyncs: this.inFlightDocResyncs,
      scheduleRecovery: (s) => this.scheduleRecovery(s)
    })
  }

  private isStateReadyToRecover(state: MutableHostRecoveryState): boolean {
    return (
      !this.disposed &&
      this.hosts.get(state.hostKey) === state &&
      state.coveredDropEpoch < state.leaseDropEpoch &&
      state.readyDropEpoch >= state.leaseDropEpoch
    )
  }

  private scheduleRecovery(state: MutableHostRecoveryState): Promise<void> {
    if (!this.isStateReadyToRecover(state) || state.activePass) {
      return state.activePass ?? Promise.resolve()
    }
    primeHostPendingPassDocs(state, this.deps.openDocuments)
    const ctx = this.pairCtx(state)
    const invalidateHost = (): void => this.invalidateHost(state.hostKey, state.route)
    const run: Promise<void> = Promise.resolve()
      .then(() => executeBoundedHostRecoveryPasses({ ...this.deps, ...ctx, state, invalidateHost }))
      .finally(() => {
        if (state.activePass === run) {
          state.activePass = null
          if (this.isStateReadyToRecover(state) && shouldRetryAfterHostRecoveryPass(state)) {
            void this.scheduleRecovery(state)
            return
          }
          flushPostRecoveryCatchUpTargets({ ...ctx, invalidateHost })
        }
      })
    state.activePass = run
    return run
  }
}
