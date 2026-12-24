import type {
  LspSyncDocumentParams,
  LspSyncDocumentResult
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import type { LspRequestCallOptions } from './lsp-cancellation-bridge'
import {
  executeDirtyReplayOpenStep,
  isEventStreamEpochAlreadyCovered,
  shouldRetryAfterHostRecoveryPass
} from './lsp-dirty-replay-open-step'
import {
  hasMatchedSessionSyncReceipt,
  recordConfirmedCoordinatorStamp
} from './lsp-document-sync-types'
import {
  compensateUnpairedCleanDocument,
  finalizeLegacyOpenSavePair,
  noteLegacySaveQueuedAfterOpen,
  noteLegacySaveWireDispatched,
  noteSyntheticDirtyOpenWireDispatched,
  type LegacyLiveSaveSettlement,
  type LegacyMidReplayOpenSettlement,
  type LegacyOpenSavePairRecord,
  type LegacyPairSettlementContext
} from './lsp-legacy-open-save-state'
import {
  makeTrackedLspDocumentKey,
  type LspOpenDocumentRegistration
} from './lsp-open-document-registry'
import type { LspReplayedDocumentCallback } from './lsp-open-document-replay'
import type { LspResyncTrackedDocumentOptions } from './lsp-runtime-client-types'
import {
  executeCoalescedSingleDocResync,
  type InFlightDocResync
} from './lsp-single-document-resync'

export {
  executeDirtyReplayOpenStep,
  isEventStreamEpochAlreadyCovered,
  noteLegacySaveQueuedAfterOpen,
  noteLegacySaveWireDispatched,
  noteSyntheticDirtyOpenWireDispatched,
  shouldRetryAfterHostRecoveryPass,
  type LegacyLiveSaveSettlement,
  type LegacyMidReplayOpenSettlement,
  type LegacyOpenSavePairRecord,
  type LegacyPairSettlementContext
}

export function runCoordinatorTrackedDocResync(params: {
  ctx: LegacyPairSettlementContext
  inFlightDocResyncs: Map<string, InFlightDocResync>
  isDisposed: () => boolean
  invalidateHost: () => void
  sendSync: (
    route: HostRoute,
    syncParams: LspSyncDocumentParams,
    callOptions?: LspRequestCallOptions
  ) => Promise<LspSyncDocumentResult>
  route: HostRoute
  documentUri: string
  options: LspResyncTrackedDocumentOptions
}): Promise<void> {
  const { ctx, route, documentUri, options } = params
  const { state } = ctx
  return executeCoalescedSingleDocResync({
    openDocuments: ctx.openDocuments,
    syncTracker: ctx.syncTracker,
    sendSync: params.sendSync,
    isDisposed: params.isDisposed,
    isHostActive: ctx.isStateActive,
    isHostRecovering: ctx.isHostRecovering,
    getCurrentDropEpoch: () => state.leaseDropEpoch,
    getBaselineFence: () => state.baselineFence,
    invalidateHost: params.invalidateHost,
    inFlightDocResyncs: params.inFlightDocResyncs,
    onConfirmedReplay: (r) =>
      recordConfirmedCoordinatorStamp({
        state,
        freshSyncedEpochByDocKey: ctx.freshSyncedEpochByDocKey,
        route,
        documentUri: r.documentUri,
        gen: r.leaseGeneration,
        version: r.sentVersion,
        dirty: r.dirty,
        text: r.text,
        confirmed: r.confirmed,
        fence: r.fence
      }),
    route,
    documentUri,
    options
  })
}

export function settleLegacyOpenReply(
  ctx: LegacyPairSettlementContext,
  params: {
    documentUri: string
    leaseGeneration: number
    openVersion: number
    targetVersion: number
    sentText: string | undefined
    openWireSendSeq: number
    result: LspSyncDocumentResult
    compensateOnFailure?: boolean
  }
): LegacyMidReplayOpenSettlement {
  const docKey = makeTrackedLspDocumentKey(ctx.state.route, params.documentUri)
  const pair = ctx.state.legacyOpenSaveByDocKey.get(docKey)
  if (
    params.result.sessionReceipts !== undefined ||
    !hasMatchedSessionSyncReceipt(params.result) ||
    !pair ||
    pair.open.leaseGeneration !== params.leaseGeneration ||
    pair.open.openVersion !== params.openVersion ||
    pair.open.wireSendSeq !== params.openWireSendSeq ||
    pair.open.epoch !== ctx.state.leaseDropEpoch
  ) {
    ctx.state.legacyOpenSaveByDocKey.delete(docKey)
    if (params.compensateOnFailure && params.result.sessionReceipts === undefined) {
      compensateUnpairedCleanDocument(
        ctx,
        params.documentUri,
        params.leaseGeneration,
        params.targetVersion
      )
    }
    return 'insufficient'
  }
  pair.open.settledSyncedSessions = params.result.syncedSessions
  if (
    !pair.save ||
    pair.save.targetVersion !== params.targetVersion ||
    pair.save.text !== params.sentText
  ) {
    ctx.state.legacyOpenSaveByDocKey.delete(docKey)
    if (params.compensateOnFailure) {
      compensateUnpairedCleanDocument(
        ctx,
        params.documentUri,
        params.leaseGeneration,
        params.targetVersion
      )
    }
    return 'insufficient'
  }
  if (pair.save.settledSyncedSessions === undefined) {
    return 'pending_save'
  }
  const outcome = finalizeLegacyOpenSavePair(ctx, docKey, pair, pair.save)
  if (outcome === 'insufficient' && params.compensateOnFailure) {
    compensateUnpairedCleanDocument(
      ctx,
      params.documentUri,
      params.leaseGeneration,
      params.targetVersion
    )
  }
  return outcome
}

export function settleLegacySaveReply(
  ctx: LegacyPairSettlementContext,
  params: {
    documentUri: string
    leaseGeneration: number
    sentVersion: number
    saveWireSendSeq: number | undefined
    result: LspSyncDocumentResult
  }
): LegacyLiveSaveSettlement {
  const docKey = makeTrackedLspDocumentKey(ctx.state.route, params.documentUri)
  const pair = ctx.state.legacyOpenSaveByDocKey.get(docKey)
  if (params.result.sessionReceipts !== undefined) {
    ctx.state.legacyOpenSaveByDocKey.delete(docKey)
    return 'unpaired'
  }
  if (
    !pair?.save ||
    pair.save.leaseGeneration !== params.leaseGeneration ||
    pair.save.targetVersion !== params.sentVersion ||
    pair.save.epoch !== ctx.state.leaseDropEpoch ||
    (params.saveWireSendSeq !== undefined && pair.save.wireSendSeq !== params.saveWireSendSeq)
  ) {
    return 'unpaired'
  }
  pair.save.settledSyncedSessions = params.result.syncedSessions
  if (pair.open.settledSyncedSessions === undefined) {
    return 'pending_open'
  }
  const outcome = finalizeLegacyOpenSavePair(ctx, docKey, pair, pair.save)
  if (outcome === 'paired') {
    return 'paired'
  }
  compensateUnpairedCleanDocument(
    ctx,
    params.documentUri,
    params.leaseGeneration,
    params.sentVersion
  )
  return 'compensated'
}

export function noteLegacySaveAbortedOrFailed(
  ctx: LegacyPairSettlementContext,
  documentUri: string,
  leaseGeneration: number | undefined,
  sentVersion: number | undefined
): void {
  if (leaseGeneration === undefined) {
    return
  }
  const docKey = makeTrackedLspDocumentKey(ctx.state.route, documentUri)
  const pair = ctx.state.legacyOpenSaveByDocKey.get(docKey)
  if (!pair?.save || pair.save.leaseGeneration !== leaseGeneration) {
    return
  }
  const openAlreadySettled = pair.open.settledSyncedSessions !== undefined
  const targetVersion = sentVersion ?? pair.save.targetVersion
  ctx.state.legacyOpenSaveByDocKey.delete(docKey)
  if (openAlreadySettled) {
    compensateUnpairedCleanDocument(ctx, documentUri, leaseGeneration, targetVersion)
  }
}

export function resolveMidReplayCleanOrRevertedOpen(params: {
  latest: LspOpenDocumentRegistration
  latestText: string | undefined
  snapshotText: string | undefined
  openGeneration: number
  openVersion: number
  openWireSendSeq: number
  openResult: LspSyncDocumentResult
  expectedVersion?: number
  isVersionAlreadyConfirmed?: (leaseGeneration: number, version: number) => boolean
  onDocumentReplayed?: LspReplayedDocumentCallback
  onLegacyCleanMidReplayOpen?: (args: {
    leaseGeneration: number
    openVersion: number
    targetVersion: number
    sentText: string | undefined
    openWireSendSeq: number
    result: LspSyncDocumentResult
  }) => LegacyMidReplayOpenSettlement
}): 'replayed' | 'awaiting_paired_save' | 'retry' {
  const { latest, latestText, snapshotText, openGeneration, openVersion, openResult } = params
  if (latest.version === openVersion) {
    if (latestText !== snapshotText) {
      return 'retry'
    }
    params.onDocumentReplayed?.({
      entry: latest,
      leaseGeneration: openGeneration,
      sentKind: 'open',
      sentVersion: openVersion,
      sentText: snapshotText,
      openChainEstablished: true,
      result: openResult
    })
    return 'replayed'
  }
  if (!latest.dirty && latest.version > openVersion) {
    if (latestText !== snapshotText) {
      return 'retry'
    }
    if (openResult.sessionReceipts !== undefined || params.expectedVersion !== undefined) {
      return params.isVersionAlreadyConfirmed?.(openGeneration, latest.version)
        ? 'replayed'
        : 'retry'
    }
    const verdict = params.onLegacyCleanMidReplayOpen?.({
      leaseGeneration: openGeneration,
      openVersion,
      targetVersion: latest.version,
      sentText: snapshotText,
      openWireSendSeq: params.openWireSendSeq,
      result: openResult
    })
    if (verdict === 'paired') {
      return 'replayed'
    }
    if (verdict === 'pending_save') {
      return 'awaiting_paired_save'
    }
  }
  return 'retry'
}
