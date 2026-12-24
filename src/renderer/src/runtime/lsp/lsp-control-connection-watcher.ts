import {
  pairingEnvironmentId,
  parseRelayedWslHostEnvironmentId
} from '../../../../shared/remote-runtime/relay/relayed-wsl-host-id'
import {
  captureHostIdentityFence,
  isHostIdentityFenceCurrent,
  type HostIdentityFence
} from '../rpc/environment-revisions/host-identity-fence'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import { onServerControlConnected } from '../workspace-layout/server/server-layout-view-report'
import { getRuntimeEnvironmentConnectionGeneration } from '../../store/slices/runtime-status/runtime-status-connection-generation'
import { applyReplayedDocPassResult } from './lsp-document-lease-coverage'
import type { LspDocumentSyncTracker } from './lsp-document-sync-tracker'
import {
  applyCoordinatorLiveDocumentSync,
  didSyncResultConfirmVersion,
  hasMatchedSessionSyncReceipt,
  raceWithAbortSignal,
  recordConfirmedCoordinatorStamp
} from './lsp-document-sync-types'
import {
  abortHostInFlightWork,
  executeBoundedHostRecoveryPasses,
  resetHostEpochTracking,
  settleEmptyHostControlReconnect
} from './lsp-host-recovery-pass-runner'
import type { PostRecoveryCatchUpTarget } from './lsp-host-recovery-tail-catchup'
import type { LegacyOpenSavePairRecord } from './lsp-legacy-open-save-pairing'
import {
  makeTrackedLspDocumentKey,
  type LspOpenDocumentRegistry
} from './lsp-open-document-registry'
import type { LspSessionStateStore } from './lsp-session-state-store'
import type { FreshSyncedDocStamp, InFlightDocResync } from './lsp-single-document-resync'

export {
  applyCoordinatorLiveDocumentSync,
  applyReplayedDocPassResult,
  didSyncResultConfirmVersion,
  executeBoundedHostRecoveryPasses,
  hasMatchedSessionSyncReceipt,
  raceWithAbortSignal,
  recordConfirmedCoordinatorStamp
}

export function handleCoordinatorControlConnected(params: {
  state: MutableHostRecoveryState
  openDocuments: LspOpenDocumentRegistry
  inFlightDocResyncs: ReadonlyMap<string, InFlightDocResync>
  ensureEventStream: (route: HostRoute) => Promise<void>
  sessionStore: LspSessionStateStore
  syncTracker: LspDocumentSyncTracker
  scheduleRecovery: (state: MutableHostRecoveryState) => Promise<void>
}): void {
  const { state, openDocuments } = params
  if (openDocuments.getForHost(state.hostKey).length === 0) {
    settleEmptyHostControlReconnect({
      state,
      inFlightDocResyncs: params.inFlightDocResyncs,
      ensureEventStream: params.ensureEventStream,
      syncTracker: params.syncTracker
    })
    return
  }
  void params.ensureEventStream(state.route).catch(() => undefined)
  if (state.readyDropEpoch === state.leaseDropEpoch) {
    resetHostEpochTracking(state, true, openDocuments)
  }
  state.readyDropEpoch = state.leaseDropEpoch
  state.readySignalSeq += 1
  abortHostInFlightWork(state, params.inFlightDocResyncs, state.leaseDropEpoch)
  params.sessionStore.markHostStaleForReconnect(state.hostKey)
  params.syncTracker.markHostRecovering(state.route, state.hostKey)
  void params.scheduleRecovery(state)
}

export function isTrackerSnapshotConfirmedAtVersion(
  syncTracker: LspDocumentSyncTracker,
  route: HostRoute,
  documentUri: string,
  leaseGeneration: number,
  version: number
): boolean {
  const snap = syncTracker.getSnapshot(route, documentUri)
  if (
    !snap ||
    snap.hostRecovering ||
    snap.leaseGeneration !== leaseGeneration ||
    snap.targetVersion !== version
  ) {
    return false
  }
  const active = snap.servers.filter((s) => s.state !== 'error' && s.state !== 'stopped')
  return active.length > 0 && active.every((s) => s.synced && s.confirmedVersion === version)
}

export function canSkipConfirmedDocReplay(params: {
  openDocuments: LspOpenDocumentRegistry
  syncTracker: LspDocumentSyncTracker
  freshSyncedEpochByDocKey: ReadonlyMap<string, FreshSyncedDocStamp>
  dispatchedDocByKey?: ReadonlyMap<string, FreshSyncedDocStamp>
  route: HostRoute
  documentUri: string
  leaseGeneration: number
  targetEpoch: number
}): boolean {
  if (
    params.openDocuments.getOpenGeneration(params.route, params.documentUri) !==
    params.leaseGeneration
  ) {
    return false
  }
  const doc = params.openDocuments.getDocument(params.route, params.documentUri)
  if (!doc || doc.needsLeaseRebuild) {
    return false
  }
  const liveText = doc.getText ? doc.getText() : doc.text
  const liveDirty = Boolean(doc.dirty)
  const matchesInEpochStamp = (stamp: FreshSyncedDocStamp | undefined): boolean =>
    Boolean(
      stamp &&
      stamp.gen === params.leaseGeneration &&
      stamp.version === doc.version &&
      stamp.epoch === params.targetEpoch &&
      (stamp.dirty === undefined || stamp.dirty === liveDirty) &&
      (stamp.text === undefined || stamp.text === liveText) &&
      isHostIdentityFenceCurrent(stamp.fence)
    )
  const docKey = makeTrackedLspDocumentKey(params.route, params.documentUri)
  if (
    matchesInEpochStamp(params.freshSyncedEpochByDocKey.get(docKey)) &&
    isTrackerSnapshotConfirmedAtVersion(
      params.syncTracker,
      params.route,
      params.documentUri,
      params.leaseGeneration,
      doc.version
    )
  ) {
    return true
  }
  return Boolean(
    matchesInEpochStamp(params.dispatchedDocByKey?.get(docKey)) &&
    params.syncTracker.hasCoveredServerReceiptAtVersion(
      params.route,
      params.documentUri,
      params.leaseGeneration,
      doc.version
    )
  )
}

export type MutableHostRecoveryState = {
  hostKey: string
  route: HostRoute
  baselineFence: HostIdentityFence
  leaseDropEpoch: number
  readyDropEpoch: number
  readySignalSeq: number
  coveredDropEpoch: number
  uncoveredDocKeys: Set<string>
  pendingPassDocKeys: Set<string>
  dispatchedDocByKey: Map<string, FreshSyncedDocStamp>
  postRecoveryCatchUpByDocKey: Map<string, PostRecoveryCatchUpTarget>
  legacyOpenSaveByDocKey: Map<string, LegacyOpenSavePairRecord>
  activePass: Promise<void> | null
  passAbort: AbortController | null
  passTargetEpoch: number | null
  lastCoveredFence: HostIdentityFence | null
  lastTerminalAttempt: { epoch: number; readySeq: number; fence: HostIdentityFence } | null
  stopControlWatch: (() => void) | null
  hasCompletedInitialSync: boolean
}

export function createMutableHostRecoveryState(params: {
  hostKey: string
  route: HostRoute
  disposed: boolean
  onControlDisconnected: (state: MutableHostRecoveryState) => void
  onControlConnected: (state: MutableHostRecoveryState) => void
}): MutableHostRecoveryState {
  const state: MutableHostRecoveryState = {
    hostKey: params.hostKey,
    route: params.route,
    baselineFence: captureHostIdentityFence(params.route),
    leaseDropEpoch: 0,
    readyDropEpoch: 0,
    readySignalSeq: 0,
    coveredDropEpoch: 0,
    uncoveredDocKeys: new Set(),
    pendingPassDocKeys: new Set(),
    dispatchedDocByKey: new Map(),
    postRecoveryCatchUpByDocKey: new Map(),
    legacyOpenSaveByDocKey: new Map(),
    activePass: null,
    passAbort: null,
    passTargetEpoch: null,
    lastCoveredFence: null,
    lastTerminalAttempt: null,
    stopControlWatch: null,
    hasCompletedInitialSync: false
  }
  if (!params.disposed) {
    state.stopControlWatch = defaultWatchControlConnection(
      params.route,
      () => params.onControlDisconnected(state),
      () => params.onControlConnected(state),
      () => state.hasCompletedInitialSync
    )
  }
  return state
}

export function defaultWatchControlConnection(
  route: HostRoute,
  onControlDisconnected: () => void,
  onControlConnected: () => void,
  hasCompletedInitialSync: () => boolean
): () => void {
  if (route.target.kind !== 'environment' || typeof window === 'undefined') {
    return () => {}
  }
  const envId = route.target.environmentId
  const relayed = parseRelayedWslHostEnvironmentId(envId)
  const controlEnvId = pairingEnvironmentId(envId)
  const watchStartedAt = Date.now()
  const runtimeEnvs = window.api?.runtimeEnvironments
  let sawNotReady = false
  let unsubscribed = false
  let lastReadySocketKey: string | null = null
  let lastSeenDiagnosticAt: number | null = null
  let lastObservedConnGen = getRuntimeEnvironmentConnectionGeneration(envId)
  let lastObservedParentConnGen = getRuntimeEnvironmentConnectionGeneration(controlEnvId)
  const notifyIfConnGenAdvanced = (): void => {
    const nextGen = getRuntimeEnvironmentConnectionGeneration(envId)
    const nextParent = getRuntimeEnvironmentConnectionGeneration(controlEnvId)
    if (
      !unsubscribed &&
      (nextGen !== lastObservedConnGen || nextParent !== lastObservedParentConnGen)
    ) {
      lastObservedConnGen = nextGen
      lastObservedParentConnGen = nextParent
      sawNotReady = false
      onControlConnected()
    }
  }

  const stopDiagnostics =
    runtimeEnvs?.onSharedControlDiagnostics?.((event) => {
      if (event.environmentId === controlEnvId) {
        if (event.diagnostics.state === 'ready') {
          lastSeenDiagnosticAt = event.diagnostics.lastConnectedAt ?? null
        } else if (!sawNotReady) {
          sawNotReady = true
          onControlDisconnected()
        }
      }
    }) ?? (() => {})

  const stopControl = onServerControlConnected(controlEnvId, () => {
    const isFirstReadyObservation = lastReadySocketKey === null
    lastReadySocketKey = `${lastSeenDiagnosticAt ?? 'unknown'}`
    const wasDisconnected = sawNotReady
    sawNotReady = false
    lastObservedConnGen = getRuntimeEnvironmentConnectionGeneration(envId)
    lastObservedParentConnGen = getRuntimeEnvironmentConnectionGeneration(controlEnvId)
    if (
      !isFirstReadyObservation ||
      wasDisconnected ||
      (hasCompletedInitialSync() &&
        (lastSeenDiagnosticAt === null || lastSeenDiagnosticAt > watchStartedAt))
    ) {
      onControlConnected()
    }
  })

  const stopStatus =
    runtimeEnvs?.onStatusChanged?.((snapshot) => {
      if (
        snapshot.environmentId === controlEnvId &&
        snapshot.transport === 'ready' &&
        snapshot.verification === 'verified' &&
        !snapshot.retired
      ) {
        notifyIfConnGenAdvanced()
        queueMicrotask(notifyIfConnGenAdvanced)
      }
    }) ?? (() => {})

  const stopRelayedStale = relayed
    ? (runtimeEnvs?.onRelayedWslHostListStale?.((pairedId) => {
        if (pairedId === relayed.pairedEnvironmentId) {
          onControlConnected()
        }
      }) ?? (() => {}))
    : () => {}
  const stops = [stopControl, stopDiagnostics, stopStatus, stopRelayedStale]
  return () => {
    unsubscribed = true
    stops.forEach((fn) => fn())
  }
}
