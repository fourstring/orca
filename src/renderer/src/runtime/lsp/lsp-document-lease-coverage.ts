import type { LspSyncDocumentResult } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { HostIdentityFence } from '../rpc/environment-revisions/host-identity-fence'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import type { MutableHostRecoveryState } from './lsp-control-connection-watcher'
import type { LspDocumentSyncTracker } from './lsp-document-sync-tracker'
import {
  didSyncResultConfirmVersion,
  hasMatchedSessionSyncReceipt,
  raceWithAbortSignal
} from './lsp-document-sync-types'
import {
  LspReplayStateMovedBeforeSendError,
  LspSyncSkippedBeforeSendError
} from './lsp-document-wire-send-queue'
import { clearInvalidatedCoordinatorHost } from './lsp-host-recovery-epoch-helpers'
import {
  makeTrackedLspDocumentKey,
  type LspOpenDocumentRegistration,
  type LspOpenDocumentRegistry
} from './lsp-open-document-registry'
import type { FreshSyncedDocStamp } from './lsp-single-document-resync'

export { clearInvalidatedCoordinatorHost }

export async function runReplayWireStep(
  stepPromise: Promise<LspSyncDocumentResult>,
  signal?: AbortSignal
): Promise<
  { kind: 'ok'; result: LspSyncDocumentResult } | { kind: 'skipped' } | { kind: 'moved' }
> {
  try {
    const result = await raceWithAbortSignal(stepPromise, signal)
    return { kind: 'ok', result }
  } catch (err) {
    if (err instanceof LspSyncSkippedBeforeSendError) {
      return { kind: 'skipped' }
    }
    if (err instanceof LspReplayStateMovedBeforeSendError) {
      return { kind: 'moved' }
    }
    throw err
  }
}

export function isMutableHostStateRecovering(
  state: MutableHostRecoveryState | undefined,
  syncTracker: LspDocumentSyncTracker
): boolean {
  return Boolean(
    state &&
    (state.activePass !== null ||
      state.readyDropEpoch < state.leaseDropEpoch ||
      syncTracker.isHostRecovering(state.hostKey))
  )
}

export function isMutableHostDocAwaitingReplay(
  state: MutableHostRecoveryState | undefined,
  syncTracker: LspDocumentSyncTracker,
  docKey: string
): boolean {
  return Boolean(
    state &&
    isMutableHostStateRecovering(state, syncTracker) &&
    (state.readyDropEpoch < state.leaseDropEpoch || state.pendingPassDocKeys.has(docKey))
  )
}

export function primeHostPendingPassDocs(
  state: MutableHostRecoveryState,
  openDocuments: LspOpenDocumentRegistry
): void {
  for (const doc of openDocuments.getForHost(state.hostKey)) {
    if (doc.needsLeaseRebuild) {
      state.pendingPassDocKeys.add(makeTrackedLspDocumentKey(state.route, doc.documentUri))
    }
  }
}

export type DocumentSyncCoverageEvaluation = {
  hasMatchedSessions: boolean
  exactVersionConfirmed: boolean
  rejectedLiveRange: boolean
  leaseEstablishedAtSentVersion: boolean
  coversLiveTarget: boolean
  confirmedAtLiveTarget: boolean
  shouldRecordInSyncTracker: boolean
}

export function evaluateDocumentSyncCoverage(params: {
  syncKind: 'open' | 'change' | 'save'
  sentVersion: number
  sentText?: string
  isFullDocumentText: boolean
  openChainEstablished: boolean
  hadLeaseGapBeforeStep: boolean
  liveDoc: LspOpenDocumentRegistration | undefined
  result: LspSyncDocumentResult
}): DocumentSyncCoverageEvaluation {
  const {
    syncKind,
    sentVersion,
    sentText,
    isFullDocumentText,
    openChainEstablished,
    hadLeaseGapBeforeStep,
    liveDoc,
    result
  } = params
  const hasMatchedSessions = hasMatchedSessionSyncReceipt(result)
  const exactVersionConfirmed =
    result.sessionReceipts !== undefined && didSyncResultConfirmVersion(result, sentVersion)
  const rejectedLiveRange =
    syncKind === 'change' &&
    !isFullDocumentText &&
    Boolean(
      result.sessionReceipts?.some(
        (r) => (r.state === 'ready' || r.state === 'indexing') && !r.synced
      )
    )
  let leaseEstablishedAtSentVersion = false
  if (syncKind === 'open') {
    leaseEstablishedAtSentVersion = hasMatchedSessions
  } else if (syncKind === 'change') {
    leaseEstablishedAtSentVersion = rejectedLiveRange
      ? false
      : hadLeaseGapBeforeStep
        ? (isFullDocumentText && openChainEstablished && hasMatchedSessions) ||
          exactVersionConfirmed
        : hasMatchedSessions
  } else if (syncKind === 'save') {
    leaseEstablishedAtSentVersion = hadLeaseGapBeforeStep
      ? exactVersionConfirmed
      : hasMatchedSessions
  }
  const liveText = liveDoc ? (liveDoc.getText ? liveDoc.getText() : liveDoc.text) : undefined
  const textMatchesLive = sentText === undefined || liveText === undefined || sentText === liveText
  const coversLiveTarget = Boolean(
    liveDoc &&
    leaseEstablishedAtSentVersion &&
    sentVersion === liveDoc.version &&
    textMatchesLive &&
    (syncKind !== 'open' || !liveDoc.dirty) &&
    (syncKind !== 'save' || !hadLeaseGapBeforeStep || !liveDoc.dirty)
  )
  const confirmedAtLiveTarget = Boolean(
    coversLiveTarget &&
    liveDoc &&
    (result.sessionReceipts !== undefined
      ? exactVersionConfirmed && (syncKind !== 'save' || !liveDoc.dirty)
      : (syncKind === 'open' || syncKind === 'change') && result.syncedSessions.length > 0)
  )
  const isUnleasedNonEmptyFallback =
    hadLeaseGapBeforeStep && !leaseEstablishedAtSentVersion && hasMatchedSessions
  const shouldRecordInSyncTracker = Boolean(
    liveDoc && sentVersion === liveDoc.version && !isUnleasedNonEmptyFallback
  )
  return {
    hasMatchedSessions,
    exactVersionConfirmed,
    rejectedLiveRange,
    leaseEstablishedAtSentVersion,
    coversLiveTarget,
    confirmedAtLiveTarget,
    shouldRecordInSyncTracker
  }
}

export function applyReplayedDocPassResult(params: {
  state: MutableHostRecoveryState
  openDocuments: LspOpenDocumentRegistry
  syncTracker: LspDocumentSyncTracker
  freshSyncedEpochByDocKey: Map<string, FreshSyncedDocStamp>
  targetEpoch: number
  passFence: HostIdentityFence
  entry: LspOpenDocumentRegistration
  leaseGeneration: number
  sentKind: 'open' | 'change'
  sentVersion: number
  sentText: string | undefined
  openChainEstablished: boolean
  result: LspSyncDocumentResult
}): void {
  const { state, entry, leaseGeneration, sentVersion, result } = params
  const liveDoc = params.openDocuments.getDocument(state.route, entry.documentUri) ?? entry
  const coverage = evaluateDocumentSyncCoverage({
    syncKind: params.sentKind,
    sentVersion,
    sentText: params.sentText,
    isFullDocumentText: true,
    openChainEstablished: params.openChainEstablished,
    hadLeaseGapBeforeStep: true,
    liveDoc,
    result
  })
  const docKey = makeTrackedLspDocumentKey(state.route, entry.documentUri)
  state.legacyOpenSaveByDocKey.delete(docKey)
  if (coverage.coversLiveTarget) {
    const stamp: FreshSyncedDocStamp = {
      gen: leaseGeneration,
      version: sentVersion,
      dirty: Boolean(liveDoc.dirty),
      text: liveDoc.getText ? liveDoc.getText() : liveDoc.text,
      epoch: params.targetEpoch,
      fence: params.passFence
    }
    state.dispatchedDocByKey.set(docKey, stamp)
    state.uncoveredDocKeys.delete(docKey)
    state.postRecoveryCatchUpByDocKey.delete(docKey)
    params.openDocuments.setNeedsLeaseRebuild(
      state.route,
      entry.documentUri,
      leaseGeneration,
      false
    )
    if (coverage.confirmedAtLiveTarget) {
      params.freshSyncedEpochByDocKey.set(docKey, stamp)
    }
  } else {
    state.dispatchedDocByKey.delete(docKey)
    params.freshSyncedEpochByDocKey.delete(docKey)
  }
  if (coverage.shouldRecordInSyncTracker || !coverage.hasMatchedSessions) {
    params.syncTracker.recordSyncResult({
      route: state.route,
      documentUri: entry.documentUri,
      leaseGeneration,
      sentVersion,
      result
    })
  }
}

export function settleSingleDocReplayResult(params: {
  route: HostRoute
  openDocuments: LspOpenDocumentRegistry
  syncTracker: LspDocumentSyncTracker
  fence: HostIdentityFence
  entry: LspOpenDocumentRegistration
  leaseGeneration: number
  sentKind: 'open' | 'change'
  sentVersion: number
  sentText: string | undefined
  openChainEstablished: boolean
  result: LspSyncDocumentResult
  onConfirmedReplay: (r: {
    documentUri: string
    leaseGeneration: number
    sentVersion: number
    dirty: boolean
    text: string | undefined
    confirmed: boolean
    fence: HostIdentityFence
  }) => void
}): void {
  const { route, entry, leaseGeneration, sentVersion, result } = params
  const liveDoc = params.openDocuments.getDocument(route, entry.documentUri) ?? entry
  const coverage = evaluateDocumentSyncCoverage({
    syncKind: params.sentKind,
    sentVersion,
    sentText: params.sentText,
    isFullDocumentText: true,
    openChainEstablished: params.openChainEstablished,
    hadLeaseGapBeforeStep: true,
    liveDoc,
    result
  })
  if (coverage.coversLiveTarget) {
    params.openDocuments.setNeedsLeaseRebuild(route, entry.documentUri, leaseGeneration, false)
    params.onConfirmedReplay({
      documentUri: entry.documentUri,
      leaseGeneration,
      sentVersion,
      dirty: Boolean(liveDoc.dirty),
      text: liveDoc.getText ? liveDoc.getText() : liveDoc.text,
      confirmed: coverage.confirmedAtLiveTarget,
      fence: params.fence
    })
  }
  if (coverage.shouldRecordInSyncTracker || !coverage.hasMatchedSessions) {
    params.syncTracker.recordSyncResult({
      route,
      documentUri: entry.documentUri,
      leaseGeneration,
      sentVersion,
      result
    })
  }
}
