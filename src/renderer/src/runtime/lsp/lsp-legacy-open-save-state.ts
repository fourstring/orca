import type { LspSyncDocumentParams } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  captureHostIdentityFence,
  isHostIdentityContinued,
  isHostIdentityFenceCurrent,
  type HostIdentityFence
} from '../rpc/environment-revisions/host-identity-fence'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import type { MutableHostRecoveryState } from './lsp-control-connection-watcher'
import type { LspDocumentSyncTracker } from './lsp-document-sync-tracker'
import { recordConfirmedCoordinatorStamp } from './lsp-document-sync-types'
import { compensateUnpairedCleanDocument } from './lsp-dirty-replay-open-step'
import { pruneClosedUncoveredDocs } from './lsp-host-recovery-epoch-helpers'
import {
  makeTrackedLspDocumentKey,
  type LspOpenDocumentRegistry,
  type LspSyncDocumentCallOptions
} from './lsp-open-document-registry'
import type { FreshSyncedDocStamp, InFlightDocResync } from './lsp-single-document-resync'
import { peekRouteSupportsPersistentControlLeases } from './lsp-stale-save-capability'

export { compensateUnpairedCleanDocument }

export function disposeCoordinatorHostMaps(params: {
  hosts: Map<string, MutableHostRecoveryState>
  inFlightDocResyncs: Map<string, InFlightDocResync>
  freshSyncedEpochByDocKey: Map<string, FreshSyncedDocStamp>
}): void {
  params.hosts.forEach((s) => {
    s.stopControlWatch?.()
    s.passAbort?.abort()
    s.postRecoveryCatchUpByDocKey.clear()
    s.legacyOpenSaveByDocKey.clear()
  })
  params.inFlightDocResyncs.forEach((f) => f.abort.abort())
  params.inFlightDocResyncs.clear()
  params.hosts.clear()
  params.freshSyncedEpochByDocKey.clear()
}

export type LegacyOpenEvidence = {
  leaseGeneration: number
  openVersion: number
  text: string
  wireSendSeq: number
  epoch: number
  fence: HostIdentityFence
  settledSyncedSessions?: readonly string[]
}

export type LegacySaveEvidence = {
  leaseGeneration: number
  targetVersion: number
  text: string
  wireSendSeq?: number
  epoch: number
  fence: HostIdentityFence
  settledSyncedSessions?: readonly string[]
}

export type LegacyOpenSavePairRecord = {
  documentUri: string
  open: LegacyOpenEvidence
  save?: LegacySaveEvidence
}

export type LegacyMidReplayOpenSettlement = 'paired' | 'pending_save' | 'insufficient'
export type LegacyLiveSaveSettlement = 'paired' | 'pending_open' | 'compensated' | 'unpaired'

export type LegacyPairSettlementContext = {
  state: MutableHostRecoveryState
  freshSyncedEpochByDocKey: Map<string, FreshSyncedDocStamp>
  openDocuments: LspOpenDocumentRegistry
  syncTracker: LspDocumentSyncTracker
  isStateActive: () => boolean
  isHostRecovering: () => boolean
  resyncTrackedDocument: (
    route: HostRoute,
    documentUri: string,
    opts: { leaseGeneration: number; expectedVersion: number }
  ) => Promise<void>
  onResyncError?: (route: HostRoute, documentUri: string, error: unknown) => void
  onHostReconnected: (route: HostRoute) => void
}

function hasExactReceiptForLease(
  syncTracker: LspDocumentSyncTracker,
  route: HostRoute,
  documentUri: string,
  leaseGeneration: number
): boolean {
  return (
    syncTracker.getSnapshot(route, documentUri)?.leaseGeneration === leaseGeneration &&
    syncTracker.getRequestStampPlan(route, documentUri).receivedExactServerReceipt
  )
}

export function noteSyntheticDirtyOpenWireDispatched(
  ctx: LegacyPairSettlementContext,
  params: {
    documentUri: string
    leaseGeneration: number | undefined
    openVersion: number
    targetVersion: number
    text: string | undefined
    wireSendSeq: number
    fence: HostIdentityFence
  }
): void {
  const { state, syncTracker } = ctx
  const { leaseGeneration, text } = params
  if (
    leaseGeneration === undefined ||
    text === undefined ||
    params.openVersion >= params.targetVersion ||
    params.wireSendSeq <= 0 ||
    !isHostIdentityContinued(state.baselineFence) ||
    hasExactReceiptForLease(syncTracker, state.route, params.documentUri, leaseGeneration) ||
    peekRouteSupportsPersistentControlLeases(state.route) === false
  ) {
    return
  }
  state.legacyOpenSaveByDocKey.set(makeTrackedLspDocumentKey(state.route, params.documentUri), {
    documentUri: params.documentUri,
    open: {
      leaseGeneration,
      openVersion: params.openVersion,
      text,
      wireSendSeq: params.wireSendSeq,
      epoch: state.leaseDropEpoch,
      fence: params.fence
    }
  })
}

export function noteLegacySaveQueuedAfterOpen(
  ctx: LegacyPairSettlementContext,
  params: {
    syncParams: LspSyncDocumentParams
    syncOptions?: LspSyncDocumentCallOptions
    leaseGeneration: number | undefined
    sentVersion: number
    fence: HostIdentityFence
  }
): void {
  const { state, openDocuments } = ctx
  if (params.syncParams.syncKind !== 'save' || params.leaseGeneration === undefined) {
    return
  }
  const docKey = makeTrackedLspDocumentKey(state.route, params.syncParams.documentUri)
  const pair = state.legacyOpenSaveByDocKey.get(docKey)
  if (!pair) {
    return
  }
  const savedText = params.syncParams.text ?? params.syncOptions?.getText?.()
  const liveDoc = openDocuments.getDocument(state.route, params.syncParams.documentUri)
  const liveText = liveDoc ? (liveDoc.getText ? liveDoc.getText() : liveDoc.text) : undefined
  const matchesOpen =
    pair.open.leaseGeneration === params.leaseGeneration &&
    pair.open.epoch === state.leaseDropEpoch &&
    pair.open.wireSendSeq > 0 &&
    isHostIdentityFenceCurrent(pair.open.fence) &&
    isHostIdentityFenceCurrent(params.fence) &&
    params.sentVersion > pair.open.openVersion &&
    savedText !== undefined &&
    savedText === pair.open.text &&
    Boolean(liveDoc && !liveDoc.dirty && liveDoc.version === params.sentVersion) &&
    liveText === savedText
  if (!matchesOpen) {
    if (!liveDoc?.dirty) {
      state.legacyOpenSaveByDocKey.delete(docKey)
    }
    return
  }
  pair.save = {
    leaseGeneration: params.leaseGeneration,
    targetVersion: params.sentVersion,
    text: savedText,
    epoch: state.leaseDropEpoch,
    fence: params.fence
  }
}

export function noteLegacySaveWireDispatched(
  ctx: LegacyPairSettlementContext,
  documentUri: string,
  leaseGeneration: number | undefined,
  sentVersion: number,
  wireSendSeq: number
): void {
  const docKey = makeTrackedLspDocumentKey(ctx.state.route, documentUri)
  const pair = ctx.state.legacyOpenSaveByDocKey.get(docKey)
  if (
    !pair?.save ||
    pair.save.leaseGeneration !== leaseGeneration ||
    pair.save.targetVersion !== sentVersion
  ) {
    return
  }
  if (wireSendSeq <= pair.open.wireSendSeq) {
    ctx.state.legacyOpenSaveByDocKey.delete(docKey)
    return
  }
  pair.save.wireSendSeq = wireSendSeq
}

export function finalizeLegacyOpenSavePair(
  ctx: LegacyPairSettlementContext,
  docKey: string,
  pair: LegacyOpenSavePairRecord,
  save: LegacySaveEvidence
): 'paired' | 'insufficient' {
  const { state, openDocuments, syncTracker } = ctx
  const { open, documentUri } = pair
  state.legacyOpenSaveByDocKey.delete(docKey)
  const liveDoc = openDocuments.getDocument(state.route, documentUri)
  const liveText = liveDoc ? (liveDoc.getText ? liveDoc.getText() : liveDoc.text) : undefined
  const validMeta =
    !hasExactReceiptForLease(syncTracker, state.route, documentUri, open.leaseGeneration) &&
    peekRouteSupportsPersistentControlLeases(state.route) !== false &&
    isHostIdentityContinued(state.baselineFence) &&
    open.epoch === state.leaseDropEpoch &&
    save.epoch === state.leaseDropEpoch &&
    isHostIdentityFenceCurrent(open.fence) &&
    isHostIdentityFenceCurrent(save.fence) &&
    open.leaseGeneration === save.leaseGeneration &&
    openDocuments.getOpenGeneration(state.route, documentUri) === open.leaseGeneration &&
    Boolean(liveDoc && !liveDoc.dirty && liveDoc.version === save.targetVersion) &&
    save.targetVersion > open.openVersion &&
    liveText !== undefined &&
    open.text === liveText &&
    save.text === liveText &&
    open.wireSendSeq > 0 &&
    save.wireSendSeq !== undefined &&
    save.wireSendSeq > open.wireSendSeq
  if (!validMeta) {
    return 'insufficient'
  }
  const openSet = new Set(open.settledSyncedSessions ?? [])
  const saveSet = new Set(save.settledSyncedSessions ?? [])
  const intersected = Array.from(openSet).filter((sessionKey) => saveSet.has(sessionKey))
  if (intersected.length === 0) {
    return 'insufficient'
  }
  syncTracker.recordSyncResult({
    route: state.route,
    documentUri,
    leaseGeneration: open.leaseGeneration,
    sentVersion: save.targetVersion,
    result: { syncedSessions: intersected }
  })
  if (openSet.size !== intersected.length || saveSet.size !== intersected.length) {
    return 'insufficient'
  }
  openDocuments.setNeedsLeaseRebuild(state.route, documentUri, open.leaseGeneration, false)
  state.postRecoveryCatchUpByDocKey.delete(docKey)
  const fence = captureHostIdentityFence(state.route)
  recordConfirmedCoordinatorStamp({
    state,
    freshSyncedEpochByDocKey: ctx.freshSyncedEpochByDocKey,
    route: state.route,
    documentUri,
    gen: open.leaseGeneration,
    version: save.targetVersion,
    dirty: false,
    text: liveText,
    confirmed: true,
    fence
  })
  pruneClosedUncoveredDocs(state, openDocuments)
  if (
    !ctx.isHostRecovering() &&
    state.uncoveredDocKeys.size === 0 &&
    state.coveredDropEpoch < state.leaseDropEpoch &&
    state.readyDropEpoch >= state.leaseDropEpoch
  ) {
    state.coveredDropEpoch = state.leaseDropEpoch
    state.lastCoveredFence = fence
    state.lastTerminalAttempt = null
    ctx.onHostReconnected(state.route)
  }
  return 'paired'
}
