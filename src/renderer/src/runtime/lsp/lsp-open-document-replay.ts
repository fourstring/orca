import type {
  LspSyncDocumentParams,
  LspSyncDocumentResult
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { createRuntimeRpcAbortError } from '../rpc/calls/abortable-runtime-environment-call'
import {
  isHostIdentityFenceCurrent,
  type HostIdentityFence
} from '../rpc/environment-revisions/host-identity-fence'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import {
  didSyncResultConfirmVersion,
  hasMatchedSessionSyncReceipt,
  raceWithAbortSignal
} from './lsp-control-connection-watcher'
import { runReplayWireStep } from './lsp-document-lease-coverage'
import {
  replayTrackedLspOpenDocuments,
  type LspHostDocumentsReplayReport,
  type ReplayWireGuard
} from './lsp-document-wire-send-queue'
import { hasPendingSuppressedCatchUpForVersion } from './lsp-host-recovery-tail-catchup'
import {
  executeDirtyReplayOpenStep,
  type LegacyPairSettlementContext
} from './lsp-legacy-open-save-pairing'
import type {
  LspOpenDocumentRegistration,
  LspOpenDocumentRegistry
} from './lsp-open-document-registry'
import type { FreshSyncedDocStamp } from './lsp-single-document-resync'
import { resolveTrackedLspDocText } from './lsp-text-content-changes'

export {
  didSyncResultConfirmVersion,
  raceWithAbortSignal,
  replayTrackedLspOpenDocuments,
  type FreshSyncedDocStamp,
  type LspHostDocumentsReplayReport
}

const MAX_SINGLE_DOC_CONVERGENCE_ATTEMPTS = 3

export type LspReplayedDocumentCallback = (params: {
  entry: LspOpenDocumentRegistration
  leaseGeneration: number
  sentKind: 'open' | 'change'
  sentVersion: number
  sentText: string | undefined
  openChainEstablished: boolean
  result: LspSyncDocumentResult
}) => void

export async function replaySingleTrackedLspOpenDocument(params: {
  openDocuments: LspOpenDocumentRegistry
  route: HostRoute
  documentUri: string
  fence: HostIdentityFence
  sendSync: (
    syncParams: LspSyncDocumentParams,
    guard?: ReplayWireGuard,
    onWireDispatched?: (wireSendSeq: number) => void
  ) => Promise<LspSyncDocumentResult>
  onDocumentReplayed?: LspReplayedDocumentCallback
  pairCtx?: LegacyPairSettlementContext
  isVersionAlreadyConfirmed?: (leaseGeneration: number, version: number) => boolean
  hasAuthoritativeSyncAtVersion?: (leaseGeneration: number, version: number) => boolean
  expectedLeaseGeneration?: number
  expectedVersion?: number
  signal?: AbortSignal
}): Promise<
  'replayed' | 'awaiting_paired_save' | 'deferred_catchup' | 'uncovered' | 'skipped' | 'fence_lost'
> {
  const {
    openDocuments,
    route,
    documentUri,
    fence,
    sendSync,
    onDocumentReplayed,
    expectedLeaseGeneration,
    expectedVersion,
    signal
  } = params
  for (let attempt = 0; attempt < MAX_SINGLE_DOC_CONVERGENCE_ATTEMPTS; attempt += 1) {
    if (signal?.aborted) {
      throw createRuntimeRpcAbortError()
    }
    if (!isHostIdentityFenceCurrent(fence)) {
      return 'fence_lost'
    }
    const current = openDocuments.getDocument(route, documentUri)
    const openGeneration = openDocuments.getOpenGeneration(route, documentUri)
    if (
      !current ||
      openGeneration === undefined ||
      (expectedLeaseGeneration !== undefined && openGeneration !== expectedLeaseGeneration) ||
      (expectedVersion !== undefined && current.version !== expectedVersion)
    ) {
      return 'skipped'
    }
    if (params.isVersionAlreadyConfirmed?.(openGeneration, current.version)) {
      return 'replayed'
    }
    const targetVersion = current.version
    const isDirty = Boolean(current.dirty)
    const snapshotText = resolveTrackedLspDocText(current)
    const frozenEntry: LspOpenDocumentRegistration = {
      ...current,
      text: snapshotText,
      getText: undefined
    }
    const baseGuard: ReplayWireGuard = {
      expectedFence: fence,
      expectedLeaseGeneration: openGeneration,
      expectedTargetVersion: targetVersion,
      expectedDirty: isDirty,
      expectedText: snapshotText
    }
    if (!isDirty) {
      const step = await runReplayWireStep(
        sendSync(openDocuments.buildReplayOpenParams(frozenEntry, targetVersion), baseGuard),
        signal
      )
      if (step.kind === 'skipped') {
        return 'skipped'
      }
      if (step.kind === 'moved') {
        continue
      }
      const { result } = step
      if (signal?.aborted) {
        throw createRuntimeRpcAbortError()
      }
      if (!isHostIdentityFenceCurrent(fence)) {
        return 'fence_lost'
      }
      const after = openDocuments.getDocument(route, documentUri)
      if (!after || openDocuments.getOpenGeneration(route, documentUri) !== openGeneration) {
        return 'skipped'
      }
      if (
        after.version === targetVersion &&
        !after.dirty &&
        resolveTrackedLspDocText(after) === snapshotText
      ) {
        const matched = hasMatchedSessionSyncReceipt(result)
        onDocumentReplayed?.({
          entry: after,
          leaseGeneration: openGeneration,
          sentKind: 'open',
          sentVersion: targetVersion,
          sentText: snapshotText,
          openChainEstablished: matched,
          result
        })
        return matched ? 'replayed' : 'uncovered'
      }
      if (
        expectedVersion !== undefined ||
        params.isVersionAlreadyConfirmed?.(openGeneration, after.version) ||
        params.hasAuthoritativeSyncAtVersion?.(openGeneration, after.version)
      ) {
        return 'replayed'
      }
      continue
    }

    const openVersion =
      current.committedVersion !== undefined && current.committedVersion < targetVersion
        ? current.committedVersion
        : Math.max(0, targetVersion - 1)
    const dirtyOpen = await executeDirtyReplayOpenStep({
      openDocuments,
      route,
      documentUri,
      fence,
      frozenEntry,
      baseGuard,
      openGeneration,
      openVersion,
      targetVersion,
      snapshotText,
      expectedVersion,
      signal,
      pairCtx: params.pairCtx,
      sendSync,
      onDocumentReplayed,
      isVersionAlreadyConfirmed: params.isVersionAlreadyConfirmed
    })
    if (dirtyOpen.kind === 'retry') {
      continue
    }
    if (dirtyOpen.kind === 'done') {
      return dirtyOpen.outcome
    }
    const { latest, latestText } = dirtyOpen
    const changeVersion = latest.version
    if (params.isVersionAlreadyConfirmed?.(openGeneration, changeVersion)) {
      return 'replayed'
    }
    const changeText = latestText
    const frozenLatest: LspOpenDocumentRegistration = {
      ...latest,
      text: changeText,
      getText: undefined
    }
    const changeGuard: ReplayWireGuard = {
      expectedFence: fence,
      expectedLeaseGeneration: openGeneration,
      expectedTargetVersion: changeVersion,
      expectedDirty: true,
      expectedText: changeText
    }
    const changeStep = await runReplayWireStep(
      sendSync(openDocuments.buildReplayDirtyChangeParams(frozenLatest, openVersion), changeGuard),
      signal
    )
    if (changeStep.kind === 'skipped') {
      return 'skipped'
    }
    if (changeStep.kind === 'moved') {
      continue
    }
    const changeResult = changeStep.result
    if (signal?.aborted) {
      throw createRuntimeRpcAbortError()
    }
    if (!isHostIdentityFenceCurrent(fence)) {
      return 'fence_lost'
    }
    const afterChange = openDocuments.getDocument(route, documentUri)
    if (!afterChange || openDocuments.getOpenGeneration(route, documentUri) !== openGeneration) {
      return 'skipped'
    }
    if (
      afterChange.version === changeVersion &&
      resolveTrackedLspDocText(afterChange) === changeText
    ) {
      onDocumentReplayed?.({
        entry: afterChange,
        leaseGeneration: openGeneration,
        sentKind: 'change',
        sentVersion: changeVersion,
        sentText: changeText,
        openChainEstablished: true,
        result: changeResult
      })
      return hasMatchedSessionSyncReceipt(changeResult) ? 'replayed' : 'uncovered'
    }
    if (
      expectedVersion !== undefined ||
      params.isVersionAlreadyConfirmed?.(openGeneration, afterChange.version) ||
      params.hasAuthoritativeSyncAtVersion?.(openGeneration, afterChange.version)
    ) {
      return 'replayed'
    }
  }
  const tailDoc = openDocuments.getDocument(route, documentUri)
  const tailGen = openDocuments.getOpenGeneration(route, documentUri)
  if (!tailDoc || tailGen === undefined) {
    return 'skipped'
  }
  if (
    params.isVersionAlreadyConfirmed?.(tailGen, tailDoc.version) ||
    params.hasAuthoritativeSyncAtVersion?.(tailGen, tailDoc.version)
  ) {
    return 'replayed'
  }
  if (
    params.pairCtx &&
    hasPendingSuppressedCatchUpForVersion(
      params.pairCtx.state,
      openDocuments,
      documentUri,
      tailGen,
      tailDoc.version
    )
  ) {
    return 'deferred_catchup'
  }
  throw new Error('LSP document replay did not converge across concurrent edits')
}
