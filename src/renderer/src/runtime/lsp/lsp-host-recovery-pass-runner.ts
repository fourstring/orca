import type {
  LspStatusListResult,
  LspSyncDocumentParams,
  LspSyncDocumentResult
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  captureHostIdentityFence,
  isHostIdentityContinued,
  isHostIdentityFenceCurrent
} from '../rpc/environment-revisions/host-identity-fence'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import type { LspRequestCallOptions } from './lsp-cancellation-bridge'
import {
  applyReplayedDocPassResult,
  type MutableHostRecoveryState
} from './lsp-control-connection-watcher'
import { refreshHostSessionsAfterRecoveryReplay } from './lsp-dirty-replay-open-step'
import { primeHostPendingPassDocs } from './lsp-document-lease-coverage'
import type { LspDocumentSyncTracker } from './lsp-document-sync-tracker'
import {
  pruneClosedUncoveredDocs,
  settleEmptyHostControlReconnect
} from './lsp-host-recovery-epoch-helpers'
import {
  collectDeferredRecoveryDocKeys,
  consumeAttemptedRecoveryCatchUpTarget
} from './lsp-host-recovery-tail-catchup'
import {
  isEventStreamEpochAlreadyCovered,
  shouldRetryAfterHostRecoveryPass,
  type LegacyPairSettlementContext
} from './lsp-legacy-open-save-pairing'
import {
  makeTrackedLspDocumentKey,
  type LspOpenDocumentRegistry
} from './lsp-open-document-registry'
import { replayTrackedLspOpenDocuments } from './lsp-open-document-replay'
import type { LspSessionStateStore } from './lsp-session-state-store'
import {
  canSkipConfirmedDocReplay,
  isTrackerSnapshotConfirmedAtVersion,
  type FreshSyncedDocStamp,
  type InFlightDocResync
} from './lsp-single-document-resync'

export {
  isEventStreamEpochAlreadyCovered,
  primeHostPendingPassDocs,
  pruneClosedUncoveredDocs,
  settleEmptyHostControlReconnect,
  shouldRetryAfterHostRecoveryPass
}

const MAX_RECOVERY_PASSES_PER_BURST = 6
const HOST_RECOVERY_RPC_TIMEOUT_MS = 15_000

export function resetHostEpochTracking(
  state: MutableHostRecoveryState,
  bumpEpoch = true,
  openDocuments?: LspOpenDocumentRegistry
): void {
  if (bumpEpoch) {
    state.leaseDropEpoch += 1
    openDocuments?.markHostNeedsLeaseRebuild(state.hostKey)
  }
  state.uncoveredDocKeys.clear()
  state.pendingPassDocKeys.clear()
  if (bumpEpoch && openDocuments) {
    for (const doc of openDocuments.getForHost(state.hostKey)) {
      const docKey = makeTrackedLspDocumentKey(state.route, doc.documentUri)
      state.uncoveredDocKeys.add(docKey)
      state.pendingPassDocKeys.add(docKey)
    }
  }
  state.dispatchedDocByKey.clear()
  state.postRecoveryCatchUpByDocKey.clear()
  state.legacyOpenSaveByDocKey.clear()
}

export function abortHostInFlightWork(
  state: MutableHostRecoveryState,
  inFlightDocResyncs: ReadonlyMap<string, InFlightDocResync>,
  beforeEpoch?: number
): void {
  if (
    state.passAbort &&
    (beforeEpoch === undefined || (state.passTargetEpoch ?? 0) < beforeEpoch)
  ) {
    state.passAbort.abort()
  }
  inFlightDocResyncs.forEach((flight) => {
    if (flight.hostKey === state.hostKey) {
      flight.superseded = true
      flight.abort.abort()
    }
  })
}

export async function executeBoundedHostRecoveryPasses(params: {
  state: MutableHostRecoveryState
  isStateActive: () => boolean
  isHostRecovering: () => boolean
  invalidateHost: () => void
  ensureEventStream: (route: HostRoute) => Promise<void>
  openDocuments: LspOpenDocumentRegistry
  sessionStore: LspSessionStateStore
  syncTracker: LspDocumentSyncTracker
  freshSyncedEpochByDocKey: Map<string, FreshSyncedDocStamp>
  resyncTrackedDocument: (
    route: HostRoute,
    documentUri: string,
    opts: { leaseGeneration: number; expectedVersion: number }
  ) => Promise<void>
  sendSync: (
    route: HostRoute,
    syncParams: LspSyncDocumentParams,
    callOptions?: LspRequestCallOptions
  ) => Promise<LspSyncDocumentResult>
  fetchStatusList: (
    route: HostRoute,
    callOptions?: LspRequestCallOptions
  ) => Promise<LspStatusListResult>
  onResyncError?: (route: HostRoute, documentUri: string, error: unknown) => void
  onHostReconnected: (route: HostRoute) => void
}): Promise<void> {
  const { state } = params
  const pairCtx: LegacyPairSettlementContext = {
    state,
    freshSyncedEpochByDocKey: params.freshSyncedEpochByDocKey,
    openDocuments: params.openDocuments,
    syncTracker: params.syncTracker,
    isStateActive: params.isStateActive,
    isHostRecovering: params.isHostRecovering,
    resyncTrackedDocument: params.resyncTrackedDocument,
    onResyncError: params.onResyncError,
    onHostReconnected: params.onHostReconnected
  }
  let lastFailedDocKeys = new Set<string>()
  try {
    for (
      let passes = 0;
      params.isStateActive() &&
      state.coveredDropEpoch < state.leaseDropEpoch &&
      state.readyDropEpoch >= state.leaseDropEpoch &&
      passes < MAX_RECOVERY_PASSES_PER_BURST;
      passes += 1
    ) {
      if (!isHostIdentityContinued(state.baselineFence)) {
        params.invalidateHost()
        return
      }
      const targetEpoch = state.leaseDropEpoch
      const passReadySeq = state.readySignalSeq
      const passFence = captureHostIdentityFence(state.route)
      const passAbort = new AbortController()
      const { signal } = passAbort
      state.passAbort = passAbort
      state.passTargetEpoch = targetEpoch
      const baseRpcOpts: LspRequestCallOptions = {
        timeoutMs: HOST_RECOVERY_RPC_TIMEOUT_MS,
        preSendSignal: signal,
        expectedFence: passFence
      }
      void params.ensureEventStream(state.route).catch(() => undefined)
      const checkContinuity = (): 'aborted' | 'fence_moved' | 'failed' | null => {
        if (!isHostIdentityContinued(state.baselineFence)) {
          params.invalidateHost()
          return 'failed'
        }
        if (signal.aborted) {
          return 'aborted'
        }
        return isHostIdentityFenceCurrent(passFence) ? null : 'fence_moved'
      }
      const report = await replayTrackedLspOpenDocuments({
        openDocuments: params.openDocuments,
        route: state.route,
        hostKey: state.hostKey,
        fence: passFence,
        pendingPassDocKeys: state.pendingPassDocKeys,
        sendSync: (syncParams, replayGuard, onWireDispatched) =>
          params.sendSync(state.route, syncParams, {
            ...baseRpcOpts,
            replayGuard,
            onWireDispatched: (seq) => {
              if (replayGuard && (!replayGuard.expectedDirty || syncParams.syncKind === 'change')) {
                consumeAttemptedRecoveryCatchUpTarget(
                  state,
                  makeTrackedLspDocumentKey(state.route, syncParams.documentUri),
                  replayGuard.expectedLeaseGeneration,
                  replayGuard.expectedTargetVersion
                )
              }
              onWireDispatched?.(seq)
            }
          }),
        onResyncError: params.onResyncError,
        pairCtx,
        signal,
        isVersionAlreadyConfirmed: (uri, gen, ver) =>
          isTrackerSnapshotConfirmedAtVersion(params.syncTracker, state.route, uri, gen, ver),
        hasAuthoritativeSyncAtVersion: (uri, gen, ver) =>
          params.syncTracker.hasAuthoritativeSyncAtVersion(state.route, uri, gen, ver),
        shouldSkipReplay: (documentUri, leaseGeneration) =>
          canSkipConfirmedDocReplay({
            openDocuments: params.openDocuments,
            syncTracker: params.syncTracker,
            freshSyncedEpochByDocKey: params.freshSyncedEpochByDocKey,
            dispatchedDocByKey: state.dispatchedDocByKey,
            route: state.route,
            documentUri,
            leaseGeneration,
            targetEpoch
          }),
        onDocumentReplayed: (replayed) =>
          applyReplayedDocPassResult({
            state,
            openDocuments: params.openDocuments,
            syncTracker: params.syncTracker,
            freshSyncedEpochByDocKey: params.freshSyncedEpochByDocKey,
            targetEpoch,
            passFence,
            ...replayed
          })
      })
      let outcome: 'completed' | 'aborted' | 'fence_moved' | 'failed' | null =
        checkContinuity() ??
        (!params.isStateActive() || report.abortedOrFenceLost ? 'failed' : null)
      if (!outcome) {
        outcome = await refreshHostSessionsAfterRecoveryReplay({
          route: state.route,
          hostKey: state.hostKey,
          baseRpcOpts,
          signal,
          passFence,
          isStateActive: params.isStateActive,
          checkContinuity,
          fetchStatusList: params.fetchStatusList,
          sessionStore: params.sessionStore
        })
      }
      if (outcome !== 'completed') {
        if (outcome === 'fence_moved' || (signal.aborted && state.leaseDropEpoch > targetEpoch)) {
          continue
        }
        lastFailedDocKeys = report.failedDocKeys
        state.lastTerminalAttempt = {
          epoch: targetEpoch,
          readySeq: passReadySeq,
          fence: passFence
        }
        break
      }
      const deferredDocKeys = collectDeferredRecoveryDocKeys(state, params.openDocuments)
      if (report.failedDocKeys.size > 0 || deferredDocKeys.size > 0) {
        lastFailedDocKeys = report.failedDocKeys
        state.uncoveredDocKeys = new Set([...report.failedDocKeys, ...deferredDocKeys])
        state.lastTerminalAttempt = {
          epoch: targetEpoch,
          readySeq: passReadySeq,
          fence: passFence
        }
        if (state.readySignalSeq > passReadySeq || state.leaseDropEpoch > targetEpoch) {
          continue
        }
        break
      }
      lastFailedDocKeys.clear()
      state.uncoveredDocKeys.clear()
      state.coveredDropEpoch = Math.max(state.coveredDropEpoch, targetEpoch)
      state.lastCoveredFence = passFence
      state.lastTerminalAttempt = null
      if (state.coveredDropEpoch >= state.leaseDropEpoch) {
        params.syncTracker.markHostReconnected(state.route, state.hostKey)
        params.onHostReconnected(state.route)
      }
    }
  } finally {
    state.passAbort = null
    state.passTargetEpoch = null
    state.pendingPassDocKeys.clear()
    if (
      params.isStateActive() &&
      state.coveredDropEpoch < state.leaseDropEpoch &&
      state.readyDropEpoch >= state.leaseDropEpoch
    ) {
      const fence = captureHostIdentityFence(state.route)
      state.lastTerminalAttempt ??= {
        epoch: state.leaseDropEpoch,
        readySeq: state.readySignalSeq,
        fence
      }
      params.syncTracker.settlePartialOrFailedHostRecovery(
        state.hostKey,
        lastFailedDocKeys,
        collectDeferredRecoveryDocKeys(state, params.openDocuments)
      )
    }
  }
}
