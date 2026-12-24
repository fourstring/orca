import type {
  LspSyncDocumentParams,
  LspSyncDocumentResult
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { HostIdentityFence } from '../rpc/environment-revisions/host-identity-fence'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import {
  LspSyncSkippedBeforeSendError,
  type ClientDocumentSendQueue,
  type LspRequestCallOptions
} from './lsp-cancellation-bridge'
import { evaluateDocumentSyncCoverage } from './lsp-document-lease-coverage'
import type { LspDocumentSyncTracker } from './lsp-document-sync-tracker'
import type { LspHostRecoveryCoordinator } from './lsp-host-recovery-coordinator'
import {
  advanceCoordinatorOnEventStreamReconnected,
  executeTwoStepDirtyGapRebuild
} from './lsp-host-recovery-epoch-helpers'
import { noteSuppressedRecoverySyncTarget } from './lsp-host-recovery-tail-catchup'
import { settleLegacySaveReply } from './lsp-legacy-open-save-pairing'
import {
  makeTrackedLspDocumentKey,
  type LspOpenDocumentRegistry,
  type LspSyncDocumentCallOptions
} from './lsp-open-document-registry'
import { isFullTextLspSyncChange, isRangeOnlyLspSyncChange } from './lsp-text-content-changes'

export { advanceCoordinatorOnEventStreamReconnected }

function isDifferentTextStaleSaveDuringLeaseGap(
  openDocuments: LspOpenDocumentRegistry,
  route: HostRoute,
  params: LspSyncDocumentParams
): boolean {
  if (params.syncKind !== 'save') {
    return false
  }
  const liveDoc = openDocuments.getDocument(route, params.documentUri)
  if (!liveDoc?.needsLeaseRebuild) {
    return false
  }
  const effectiveSavedVersion = params.savedVersion ?? params.version
  if (effectiveSavedVersion === undefined || effectiveSavedVersion >= liveDoc.version) {
    return false
  }
  const liveText = liveDoc.getText ? liveDoc.getText() : liveDoc.text
  return params.text === undefined || params.text !== liveText
}

export type DispatchedClientDocumentSync = {
  result: LspSyncDocumentResult
  actualSentKind: LspSyncDocumentParams['syncKind']
  actualSentVersion: number
  actualSentText: string | undefined
  isFullDocumentText: boolean
  openChainEstablished: boolean
  hadLeaseGapBeforeStep: boolean
  wireSendSeq?: number
}

export async function dispatchClientSyncOrRebuildGap(deps: {
  route: HostRoute
  params: LspSyncDocumentParams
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
  const { route, params, syncOptions, openDocuments, capturedLeaseGen, sentVersion, fence } = deps
  const liveDoc = openDocuments.getDocument(route, params.documentUri)
  const hadLeaseGapBeforeStep = Boolean(liveDoc?.needsLeaseRebuild)
  const awaitingHostReplay = deps.recoveryCoordinator.isDocAwaitingActiveHostReplay(
    route,
    params.documentUri
  )
  if (isDifferentTextStaleSaveDuringLeaseGap(openDocuments, route, params)) {
    throw new LspSyncSkippedBeforeSendError()
  }
  if (
    params.syncKind === 'change' &&
    hadLeaseGapBeforeStep &&
    awaitingHostReplay &&
    isRangeOnlyLspSyncChange(params)
  ) {
    if (
      capturedLeaseGen !== undefined &&
      liveDoc &&
      liveDoc.version === sentVersion &&
      openDocuments.getOpenGeneration(route, params.documentUri) === capturedLeaseGen
    ) {
      const suppressedText = liveDoc.getText ? liveDoc.getText() : liveDoc.text
      if (suppressedText !== undefined) {
        deps.recoveryCoordinator.withHostPairCtx(route, true, (ctx) =>
          noteSuppressedRecoverySyncTarget({
            state: ctx.state,
            route,
            documentUri: params.documentUri,
            leaseGeneration: capturedLeaseGen,
            version: sentVersion,
            dirty: Boolean(liveDoc.dirty),
            text: suppressedText,
            fence
          })
        )
      }
    }
    throw new LspSyncSkippedBeforeSendError()
  }
  if (params.syncKind !== 'change' || !hadLeaseGapBeforeStep || awaitingHostReplay) {
    const liveText = liveDoc ? (liveDoc.getText ? liveDoc.getText() : liveDoc.text) : params.text
    const isFullDocumentText = params.syncKind === 'open' || isFullTextLspSyncChange(params)
    const result = await deps.dispatchWireSync(
      route,
      params,
      deps.wireOptions,
      deps.preferNonBlocking
    )
    return {
      result,
      actualSentKind: params.syncKind,
      actualSentVersion: sentVersion,
      actualSentText: liveText,
      isFullDocumentText,
      openChainEstablished: params.syncKind === 'open',
      hadLeaseGapBeforeStep,
      wireSendSeq: deps.getDispatchedWireSeq()
    }
  }
  if (!liveDoc || liveDoc.version !== sentVersion || !liveDoc.dirty) {
    throw new LspSyncSkippedBeforeSendError()
  }
  return executeTwoStepDirtyGapRebuild({
    route,
    documentUri: params.documentUri,
    liveDoc,
    syncOptions,
    openDocuments,
    recoveryCoordinator: deps.recoveryCoordinator,
    sendQueue: deps.sendQueue,
    getDispatchedWireSeq: deps.getDispatchedWireSeq,
    capturedLeaseGen,
    sentVersion,
    fence,
    checkCancelled: deps.checkCancelled,
    wireOptions: deps.wireOptions,
    preferNonBlocking: deps.preferNonBlocking,
    dispatchWireSync: deps.dispatchWireSync
  })
}

export function settleLiveClientDocumentSyncResult(deps: {
  route: HostRoute
  documentUri: string
  leaseGeneration: number
  requestedVersion: number
  dispatched: DispatchedClientDocumentSync
  openDocuments: LspOpenDocumentRegistry
  recoveryCoordinator: LspHostRecoveryCoordinator
  syncTracker: LspDocumentSyncTracker
}): void {
  const { route, documentUri, leaseGeneration, requestedVersion, dispatched, openDocuments } = deps
  const kind = dispatched.actualSentKind
  if (kind === 'close' || kind === 'await') {
    return
  }
  if (kind === 'save') {
    if (dispatched.result.sessionReceipts !== undefined) {
      deps.recoveryCoordinator.withHostPairCtx(route, false, (ctx) =>
        ctx.state.legacyOpenSaveByDocKey.delete(makeTrackedLspDocumentKey(route, documentUri))
      )
    } else if (dispatched.hadLeaseGapBeforeStep) {
      const legacySave = deps.recoveryCoordinator.withHostPairCtx(route, false, (ctx) =>
        settleLegacySaveReply(ctx, {
          documentUri,
          leaseGeneration,
          sentVersion: dispatched.actualSentVersion,
          saveWireSendSeq: dispatched.wireSendSeq,
          result: dispatched.result
        })
      )
      if (
        legacySave === 'paired' ||
        legacySave === 'pending_open' ||
        legacySave === 'compensated'
      ) {
        return
      }
    }
  }
  const currentDoc = openDocuments.getDocument(route, documentUri)
  const coverage = evaluateDocumentSyncCoverage({
    syncKind: kind,
    sentVersion: dispatched.actualSentVersion,
    sentText: dispatched.actualSentText,
    isFullDocumentText: dispatched.isFullDocumentText,
    openChainEstablished: dispatched.openChainEstablished,
    hadLeaseGapBeforeStep: dispatched.hadLeaseGapBeforeStep,
    liveDoc: currentDoc,
    result: dispatched.result
  })
  const coordinatorCovered =
    coverage.coversLiveTarget ||
    (!dispatched.hadLeaseGapBeforeStep && coverage.leaseEstablishedAtSentVersion)
  if (coverage.coversLiveTarget) {
    openDocuments.setNeedsLeaseRebuild(route, documentUri, leaseGeneration, false)
  } else if (
    !coordinatorCovered &&
    (kind === 'open' || kind === 'change' || dispatched.hadLeaseGapBeforeStep)
  ) {
    openDocuments.setNeedsLeaseRebuild(route, documentUri, leaseGeneration, true)
  }
  deps.recoveryCoordinator.noteLiveDocumentSynced(
    route,
    documentUri,
    leaseGeneration,
    dispatched.actualSentVersion,
    coordinatorCovered,
    coverage.confirmedAtLiveTarget
  )
  if (coverage.shouldRecordInSyncTracker) {
    deps.syncTracker.recordSyncResult({
      route,
      documentUri,
      leaseGeneration,
      sentVersion: dispatched.actualSentVersion,
      result: dispatched.result
    })
  } else if (!coverage.hasMatchedSessions && currentDoc?.version === requestedVersion) {
    deps.syncTracker.recordSyncResult({
      route,
      documentUri,
      leaseGeneration,
      sentVersion: requestedVersion,
      result: dispatched.result
    })
  }
  const docAfter = openDocuments.getDocument(route, documentUri)
  const needsPostSaveRebuild =
    kind === 'save' &&
    Boolean(docAfter?.needsLeaseRebuild) &&
    !docAfter?.dirty &&
    !coverage.confirmedAtLiveTarget
  if (
    (coverage.rejectedLiveRange || needsPostSaveRebuild) &&
    docAfter?.version === requestedVersion &&
    !deps.recoveryCoordinator.isHostRecovering(route)
  ) {
    void deps.recoveryCoordinator
      .resyncTrackedDocument(route, documentUri, {
        leaseGeneration,
        expectedVersion: requestedVersion
      })
      .catch(() => undefined)
  }
}
