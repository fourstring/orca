import type {
  LspStatusListResult,
  LspSyncDocumentParams,
  LspSyncDocumentResult
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { createRuntimeRpcAbortError } from '../rpc/calls/abortable-runtime-environment-call'
import {
  captureHostIdentityFence,
  isHostIdentityContinued,
  isHostIdentityFenceCurrent,
  type HostIdentityFence
} from '../rpc/environment-revisions/host-identity-fence'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import type { LspRequestCallOptions } from './lsp-cancellation-bridge'
import type { MutableHostRecoveryState } from './lsp-control-connection-watcher'
import { runReplayWireStep } from './lsp-document-lease-coverage'
import { hasMatchedSessionSyncReceipt, raceWithAbortSignal } from './lsp-document-sync-types'
import type { ReplayWireGuard } from './lsp-document-wire-send-queue'
import {
  consumeAttemptedRecoveryCatchUpTarget,
  noteSuppressedRecoverySyncTarget,
  settleDeferredDocAfterCatchUp
} from './lsp-host-recovery-tail-catchup'
import {
  noteSyntheticDirtyOpenWireDispatched,
  resolveMidReplayCleanOrRevertedOpen,
  settleLegacyOpenReply,
  type LegacyPairSettlementContext
} from './lsp-legacy-open-save-pairing'
import {
  makeTrackedLspDocumentKey,
  type LspOpenDocumentRegistration,
  type LspOpenDocumentRegistry
} from './lsp-open-document-registry'
import type { LspReplayedDocumentCallback } from './lsp-open-document-replay'
import type { LspSessionStateStore } from './lsp-session-state-store'
import { resolveTrackedLspDocText } from './lsp-text-content-changes'

export function shouldRetryAfterHostRecoveryPass(state: MutableHostRecoveryState): boolean {
  const term = state.lastTerminalAttempt
  return (
    !term ||
    state.leaseDropEpoch > term.epoch ||
    state.readySignalSeq > term.readySeq ||
    (!isHostIdentityFenceCurrent(term.fence) && isHostIdentityContinued(state.baselineFence))
  )
}

export function isEventStreamEpochAlreadyCovered(state: MutableHostRecoveryState): boolean {
  return (
    state.uncoveredDocKeys.size === 0 &&
    state.readyDropEpoch === state.leaseDropEpoch &&
    state.coveredDropEpoch >= state.leaseDropEpoch &&
    state.leaseDropEpoch > 0 &&
    state.lastCoveredFence !== null &&
    isHostIdentityFenceCurrent(state.lastCoveredFence)
  )
}

export function compensateUnpairedCleanDocument(
  ctx: LegacyPairSettlementContext,
  documentUri: string,
  leaseGeneration: number,
  targetVersion: number
): void {
  const { state } = ctx
  if (
    !ctx.isStateActive() ||
    !isHostIdentityContinued(state.baselineFence) ||
    ctx.openDocuments.getOpenGeneration(state.route, documentUri) !== leaseGeneration
  ) {
    return
  }
  const liveDoc = ctx.openDocuments.getDocument(state.route, documentUri)
  const liveText = liveDoc ? (liveDoc.getText ? liveDoc.getText() : liveDoc.text) : undefined
  if (!liveDoc || liveDoc.dirty || liveDoc.version !== targetVersion || liveText === undefined) {
    return
  }
  const docKey = makeTrackedLspDocumentKey(state.route, documentUri)
  ctx.openDocuments.setNeedsLeaseRebuild(state.route, documentUri, leaseGeneration, true)
  state.uncoveredDocKeys.add(docKey)
  const fence = captureHostIdentityFence(state.route)
  if (ctx.isHostRecovering()) {
    noteSuppressedRecoverySyncTarget({
      state,
      route: state.route,
      documentUri,
      leaseGeneration,
      version: targetVersion,
      dirty: false,
      text: liveText,
      fence
    })
    return
  }
  const targetEpoch = state.leaseDropEpoch
  void ctx
    .resyncTrackedDocument(state.route, documentUri, {
      leaseGeneration,
      expectedVersion: targetVersion
    })
    .catch((err) => ctx.onResyncError?.(state.route, documentUri, err))
    .finally(() =>
      settleDeferredDocAfterCatchUp({
        ...ctx,
        docKey,
        documentUri,
        leaseGeneration,
        expectedVersion: targetVersion,
        targetEpoch
      })
    )
}

export async function refreshHostSessionsAfterRecoveryReplay(params: {
  route: HostRoute
  hostKey: string
  baseRpcOpts: LspRequestCallOptions
  signal: AbortSignal
  passFence: HostIdentityFence
  isStateActive: () => boolean
  checkContinuity: () => 'aborted' | 'fence_moved' | 'failed' | null
  fetchStatusList: (
    route: HostRoute,
    callOptions?: LspRequestCallOptions
  ) => Promise<LspStatusListResult>
  sessionStore: LspSessionStateStore
}): Promise<'completed' | 'aborted' | 'fence_moved' | 'failed'> {
  let outcome: 'completed' | 'aborted' | 'fence_moved' | 'failed' | null = null
  try {
    const snapshot = await raceWithAbortSignal(
      params.fetchStatusList(params.route, params.baseRpcOpts),
      params.signal
    )
    if (
      !params.signal.aborted &&
      params.isStateActive() &&
      isHostIdentityFenceCurrent(params.passFence)
    ) {
      if (Array.isArray(snapshot?.sessions)) {
        params.sessionStore.replaceHostSessions(params.hostKey, snapshot.sessions)
      } else {
        params.sessionStore.armFallbackStaleEvictionOnNextPush(params.hostKey)
      }
    }
  } catch {
    outcome = params.checkContinuity()
    if (!outcome) {
      params.sessionStore.armFallbackStaleEvictionOnNextPush(params.hostKey)
    }
  }
  return outcome ?? params.checkContinuity() ?? (params.isStateActive() ? 'completed' : 'failed')
}

export async function executeDirtyReplayOpenStep(params: {
  openDocuments: LspOpenDocumentRegistry
  route: HostRoute
  documentUri: string
  fence: HostIdentityFence
  frozenEntry: LspOpenDocumentRegistration
  baseGuard: ReplayWireGuard
  openGeneration: number
  openVersion: number
  targetVersion: number
  snapshotText: string | undefined
  expectedVersion?: number
  signal?: AbortSignal
  pairCtx?: LegacyPairSettlementContext
  sendSync: (
    syncParams: LspSyncDocumentParams,
    guard?: ReplayWireGuard,
    onWireDispatched?: (wireSendSeq: number) => void
  ) => Promise<LspSyncDocumentResult>
  onDocumentReplayed?: LspReplayedDocumentCallback
  isVersionAlreadyConfirmed?: (leaseGeneration: number, version: number) => boolean
}): Promise<
  | {
      kind: 'proceed_to_change'
      latest: LspOpenDocumentRegistration
      latestText: string | undefined
    }
  | { kind: 'retry' }
  | {
      kind: 'done'
      outcome: 'replayed' | 'awaiting_paired_save' | 'uncovered' | 'skipped' | 'fence_lost'
    }
> {
  const { openDocuments, route, documentUri, fence, openGeneration, openVersion, targetVersion } =
    params
  const { snapshotText, signal, pairCtx } = params
  const docKey = makeTrackedLspDocumentKey(route, documentUri)
  let openWireSendSeq = 0
  let openStep: Awaited<ReturnType<typeof runReplayWireStep>>
  try {
    openStep = await runReplayWireStep(
      params.sendSync(
        openDocuments.buildReplayOpenParams(params.frozenEntry, openVersion),
        params.baseGuard,
        (seq) => {
          openWireSendSeq = seq
          if (pairCtx) {
            noteSyntheticDirtyOpenWireDispatched(pairCtx, {
              documentUri,
              leaseGeneration: openGeneration,
              openVersion,
              targetVersion,
              text: snapshotText,
              wireSendSeq: seq,
              fence
            })
          }
        }
      ),
      signal
    )
  } catch (err) {
    if (pairCtx && !signal?.aborted && isHostIdentityFenceCurrent(fence)) {
      consumeAttemptedRecoveryCatchUpTarget(pairCtx.state, docKey, openGeneration, targetVersion)
    }
    throw err
  }
  if (openStep.kind === 'skipped') {
    return { kind: 'done', outcome: 'skipped' }
  }
  if (openStep.kind === 'moved') {
    return { kind: 'retry' }
  }
  const openResult = openStep.result
  if (signal?.aborted) {
    throw createRuntimeRpcAbortError()
  }
  if (!isHostIdentityFenceCurrent(fence)) {
    return { kind: 'done', outcome: 'fence_lost' }
  }
  const latest = openDocuments.getDocument(route, documentUri)
  if (
    !latest ||
    openDocuments.getOpenGeneration(route, documentUri) !== openGeneration ||
    (params.expectedVersion !== undefined && latest.version !== params.expectedVersion)
  ) {
    return { kind: 'done', outcome: 'skipped' }
  }
  if (!hasMatchedSessionSyncReceipt(openResult)) {
    if (pairCtx) {
      consumeAttemptedRecoveryCatchUpTarget(pairCtx.state, docKey, openGeneration, targetVersion)
    }
    params.onDocumentReplayed?.({
      entry: latest,
      leaseGeneration: openGeneration,
      sentKind: 'open',
      sentVersion: openVersion,
      sentText: snapshotText,
      openChainEstablished: false,
      result: openResult
    })
    return { kind: 'done', outcome: 'uncovered' }
  }
  const latestText = resolveTrackedLspDocText(latest)
  if (!latest.dirty || (targetVersion > 0 && latest.version <= openVersion)) {
    const mid = resolveMidReplayCleanOrRevertedOpen({
      latest,
      latestText,
      snapshotText,
      openGeneration,
      openVersion,
      openWireSendSeq,
      openResult,
      expectedVersion: params.expectedVersion,
      isVersionAlreadyConfirmed: params.isVersionAlreadyConfirmed,
      onDocumentReplayed: params.onDocumentReplayed,
      ...(pairCtx
        ? {
            onLegacyCleanMidReplayOpen: (info) =>
              settleLegacyOpenReply(pairCtx, { documentUri, ...info })
          }
        : {})
    })
    return mid === 'retry' ? { kind: 'retry' } : { kind: 'done', outcome: mid }
  }
  return { kind: 'proceed_to_change', latest, latestText }
}
