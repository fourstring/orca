import type {
  LspSyncDocumentParams,
  LspSyncDocumentResult
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  captureHostIdentityFence,
  type HostIdentityFence
} from '../rpc/environment-revisions/host-identity-fence'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import {
  LspSyncSkippedBeforeSendError,
  type ClientDocumentSendQueue,
  type LspRequestCallOptions
} from './lsp-cancellation-bridge'
import type { MutableHostRecoveryState } from './lsp-control-connection-watcher'
import type { DispatchedClientDocumentSync } from './lsp-document-gap-rebuild'
import type { LspDocumentSyncTracker } from './lsp-document-sync-tracker'
import { hasMatchedSessionSyncReceipt } from './lsp-document-sync-types'
import type { LspHostRecoveryCoordinator } from './lsp-host-recovery-coordinator'
import {
  abortHostInFlightWork,
  isEventStreamEpochAlreadyCovered,
  resetHostEpochTracking
} from './lsp-host-recovery-pass-runner'
import {
  noteSyntheticDirtyOpenWireDispatched,
  settleLegacyOpenReply
} from './lsp-legacy-open-save-pairing'
import {
  makeTrackedLspDocumentKey,
  type LspOpenDocumentRegistration,
  type LspOpenDocumentRegistry,
  type LspSyncDocumentCallOptions
} from './lsp-open-document-registry'
import type { LspSessionStateStore } from './lsp-session-state-store'
import type { FreshSyncedDocStamp, InFlightDocResync } from './lsp-single-document-resync'

export function trackClientOpenDocument(deps: {
  route: HostRoute
  entry: LspOpenDocumentRegistration
  leaseGeneration?: number
  openDocuments: LspOpenDocumentRegistry
  sessionStore: LspSessionStateStore
  syncTracker: LspDocumentSyncTracker
  recoveryCoordinator: LspHostRecoveryCoordinator
}): number {
  deps.recoveryCoordinator.ensureHostWatched(deps.route)
  const tracked = deps.openDocuments.trackOpen(deps.route, deps.entry, deps.leaseGeneration)
  if (tracked.accepted) {
    deps.syncTracker.noteDocumentRegistered({
      route: deps.route,
      documentUri: deps.entry.documentUri,
      leaseGeneration: tracked.leaseGeneration,
      version: deps.entry.version,
      fence: captureHostIdentityFence(deps.route),
      isOpen: true
    })
    deps.sessionStore.notifyExternalScopeChanged()
  }
  return tracked.leaseGeneration
}

export function untrackClientOpenDocument(deps: {
  route: HostRoute
  documentUri: string
  leaseGeneration?: number
  openDocuments: LspOpenDocumentRegistry
  sessionStore: LspSessionStateStore
  syncTracker: LspDocumentSyncTracker
  recoveryCoordinator: LspHostRecoveryCoordinator
}): void {
  const removed = deps.openDocuments.untrack(deps.route, deps.documentUri, deps.leaseGeneration)
  if (removed) {
    deps.recoveryCoordinator.noteDocumentClosed(deps.route, deps.documentUri)
    deps.syncTracker.noteDocumentClosed(deps.route, deps.documentUri, deps.leaseGeneration)
    deps.sessionStore.notifyExternalScopeChanged()
  }
}

export function settleEmptyHostControlReconnect(params: {
  state: MutableHostRecoveryState
  inFlightDocResyncs: ReadonlyMap<string, InFlightDocResync>
  ensureEventStream: (route: HostRoute) => Promise<void>
  syncTracker: LspDocumentSyncTracker
}): void {
  const { state } = params
  state.readyDropEpoch = state.leaseDropEpoch
  state.readySignalSeq += 1
  resetHostEpochTracking(state, false)
  state.coveredDropEpoch = state.leaseDropEpoch
  state.lastCoveredFence = captureHostIdentityFence(state.route)
  abortHostInFlightWork(state, params.inFlightDocResyncs)
  void params.ensureEventStream(state.route).catch(() => undefined)
  params.syncTracker.markHostReconnected(state.route, state.hostKey)
}

export function pruneClosedUncoveredDocs(
  state: MutableHostRecoveryState,
  openDocuments: LspOpenDocumentRegistry
): void {
  const openDocKeys = new Set(
    openDocuments
      .getForHost(state.hostKey)
      .map((doc) => makeTrackedLspDocumentKey(state.route, doc.documentUri))
  )
  for (const key of Array.from(state.uncoveredDocKeys)) {
    if (!openDocKeys.has(key)) {
      state.uncoveredDocKeys.delete(key)
      state.pendingPassDocKeys.delete(key)
      state.postRecoveryCatchUpByDocKey.delete(key)
      state.legacyOpenSaveByDocKey.delete(key)
    }
  }
}

export function advanceCoordinatorOnEventStreamReconnected(params: {
  state: MutableHostRecoveryState
  openDocuments: LspOpenDocumentRegistry
  inFlightDocResyncs: ReadonlyMap<string, InFlightDocResync>
  syncTracker: LspDocumentSyncTracker
  scheduleRecovery: (state: MutableHostRecoveryState) => Promise<void>
}): Promise<void> {
  const { state, openDocuments } = params
  pruneClosedUncoveredDocs(state, openDocuments)
  if (isEventStreamEpochAlreadyCovered(state)) {
    return Promise.resolve()
  }
  const isNewEpoch =
    state.readyDropEpoch === state.leaseDropEpoch &&
    state.activePass === null &&
    state.coveredDropEpoch >= state.leaseDropEpoch
  if (isNewEpoch) {
    resetHostEpochTracking(state, true, openDocuments)
    params.syncTracker.markHostRecovering(state.route, state.hostKey)
  }
  state.readyDropEpoch = state.leaseDropEpoch
  state.readySignalSeq += 1
  abortHostInFlightWork(state, params.inFlightDocResyncs, state.leaseDropEpoch)
  return params.scheduleRecovery(state)
}

export function clearInvalidatedCoordinatorHost(params: {
  hostKey: string
  fallbackRoute?: HostRoute
  hosts: Map<string, MutableHostRecoveryState>
  inFlightDocResyncs: Map<string, InFlightDocResync>
  freshSyncedEpochByDocKey: Map<string, FreshSyncedDocStamp>
  onHostInvalidated: (hostKey: string, route?: HostRoute) => void
}): void {
  const state = params.hosts.get(params.hostKey)
  state?.stopControlWatch?.()
  state?.passAbort?.abort()
  state?.postRecoveryCatchUpByDocKey.clear()
  state?.legacyOpenSaveByDocKey.clear()
  params.inFlightDocResyncs.forEach((f) => {
    if (f.hostKey === params.hostKey) {
      f.abort.abort()
    }
  })
  params.hosts.delete(params.hostKey)
  Array.from(params.freshSyncedEpochByDocKey.keys()).forEach((k) => {
    if (k.startsWith(`${params.hostKey}\0`)) {
      params.freshSyncedEpochByDocKey.delete(k)
    }
  })
  params.onHostInvalidated(params.hostKey, state?.route ?? params.fallbackRoute)
}

export async function executeTwoStepDirtyGapRebuild(deps: {
  route: HostRoute
  documentUri: string
  liveDoc: LspOpenDocumentRegistration
  syncOptions?: LspSyncDocumentCallOptions
  openDocuments: LspOpenDocumentRegistry
  recoveryCoordinator: LspHostRecoveryCoordinator
  sendQueue: ClientDocumentSendQueue
  getDispatchedWireSeq: () => number | undefined
  capturedLeaseGen: number | undefined
  sentVersion: number
  fence: HostIdentityFence
  checkCancelled: () => void
  wireOptions: LspRequestCallOptions
  preferNonBlocking: boolean
  dispatchWireSync: (
    route: HostRoute,
    params: LspSyncDocumentParams,
    callOptions?: LspRequestCallOptions,
    preferNonBlocking?: boolean
  ) => Promise<LspSyncDocumentResult>
}): Promise<DispatchedClientDocumentSync> {
  const { route, documentUri, liveDoc, openDocuments, capturedLeaseGen, sentVersion, fence } = deps
  const fullText = liveDoc.text ?? (liveDoc.getText ? liveDoc.getText() : '')
  const frozen: LspOpenDocumentRegistration = { ...liveDoc, text: fullText, getText: undefined }
  const openVersion =
    liveDoc.committedVersion !== undefined && liveDoc.committedVersion < sentVersion
      ? liveDoc.committedVersion
      : Math.max(0, sentVersion - 1)
  let openWireSeq = 0
  const stepOpts: LspRequestCallOptions = {
    timeoutMs: deps.syncOptions?.timeoutMs,
    expectedFence: fence,
    ...(deps.syncOptions?.signal ? { preSendSignal: deps.syncOptions.signal } : {}),
    beforeWireSend: () => {
      deps.checkCancelled()
      if (
        capturedLeaseGen !== undefined &&
        openDocuments.getOpenGeneration(route, documentUri) !== capturedLeaseGen
      ) {
        throw new LspSyncSkippedBeforeSendError()
      }
      openWireSeq = deps.sendQueue.nextWireSendSeq()
      deps.recoveryCoordinator.withHostPairCtx(route, true, (ctx) =>
        noteSyntheticDirtyOpenWireDispatched(ctx, {
          documentUri,
          leaseGeneration: capturedLeaseGen,
          openVersion,
          targetVersion: sentVersion,
          text: fullText,
          wireSendSeq: openWireSeq,
          fence
        })
      )
    }
  }
  const openRes = await deps.dispatchWireSync(
    route,
    openDocuments.buildReplayOpenParams(frozen, openVersion),
    stepOpts,
    true
  )
  const openMatched = hasMatchedSessionSyncReceipt(openRes)
  const afterOpen = openDocuments.getDocument(route, documentUri)
  const afterOpenText = afterOpen ? (afterOpen.getText ? afterOpen.getText() : afterOpen.text) : ''
  if (
    !openMatched ||
    !afterOpen ||
    (capturedLeaseGen !== undefined &&
      openDocuments.getOpenGeneration(route, documentUri) !== capturedLeaseGen) ||
    afterOpen.version !== sentVersion ||
    !afterOpen.dirty ||
    afterOpenText !== fullText
  ) {
    if (
      openMatched &&
      afterOpen &&
      capturedLeaseGen !== undefined &&
      openDocuments.getOpenGeneration(route, documentUri) === capturedLeaseGen &&
      !afterOpen.dirty &&
      afterOpen.version > openVersion &&
      afterOpenText === fullText &&
      openRes.sessionReceipts === undefined
    ) {
      deps.recoveryCoordinator.withHostPairCtx(route, false, (ctx) =>
        settleLegacyOpenReply(ctx, {
          documentUri,
          leaseGeneration: capturedLeaseGen,
          openVersion,
          targetVersion: afterOpen.version,
          sentText: fullText,
          openWireSendSeq: openWireSeq,
          result: openRes,
          compensateOnFailure: true
        })
      )
    }
    return {
      result: openRes,
      actualSentKind: 'open',
      actualSentVersion: openVersion,
      actualSentText: fullText,
      isFullDocumentText: true,
      openChainEstablished: openMatched,
      hadLeaseGapBeforeStep: true,
      wireSendSeq: openWireSeq
    }
  }
  const changeOpts: LspRequestCallOptions = {
    ...deps.wireOptions,
    beforeWireSend: () => {
      const cur = openDocuments.getDocument(route, documentUri)
      const curText = cur ? (cur.getText ? cur.getText() : cur.text) : undefined
      if (!cur || cur.version !== sentVersion || !cur.dirty || curText !== fullText) {
        throw new LspSyncSkippedBeforeSendError()
      }
      deps.wireOptions.beforeWireSend?.()
    }
  }
  const changeRes = await deps.dispatchWireSync(
    route,
    openDocuments.buildReplayDirtyChangeParams(frozen, openVersion),
    changeOpts,
    deps.preferNonBlocking
  )
  return {
    result: changeRes,
    actualSentKind: 'change',
    actualSentVersion: sentVersion,
    actualSentText: fullText,
    isFullDocumentText: true,
    openChainEstablished: true,
    hadLeaseGapBeforeStep: true,
    wireSendSeq: deps.getDispatchedWireSeq()
  }
}
