import type {
  LspSyncDocumentParams,
  LspSyncDocumentResult
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { createRuntimeRpcAbortError } from '../rpc/calls/abortable-runtime-environment-call'
import { HostRouteUnverifiableError } from '../rpc/calls/host-route-call'
import {
  captureHostIdentityFence,
  isHostIdentityContinued,
  isHostIdentityFenceCurrent
} from '../rpc/environment-revisions/host-identity-fence'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import {
  LspSyncSkippedBeforeSendError,
  type ClientDocumentSendQueue,
  type LspRequestCallOptions
} from './lsp-cancellation-bridge'
import type { LspDocumentSyncTracker } from './lsp-document-sync-tracker'
import { assertPreSendSyncViable } from './lsp-document-sync-types'
import type { LspHostRecoveryCoordinator } from './lsp-host-recovery-coordinator'
import {
  hostRouteKey,
  makeTrackedLspDocumentKey,
  type LspOpenDocumentRegistry,
  type LspSyncDocumentCallOptions
} from './lsp-open-document-registry'
import {
  trackClientOpenDocument,
  untrackClientOpenDocument
} from './lsp-host-recovery-epoch-helpers'
import {
  noteLegacySaveAbortedOrFailed,
  noteLegacySaveQueuedAfterOpen,
  noteLegacySaveWireDispatched
} from './lsp-legacy-open-save-pairing'
import type { LspSessionStateStore } from './lsp-session-state-store'
import {
  peekRouteSupportsPerServerDocumentSync,
  recordAndGateLspDocumentSync,
  resolveRoutePerServerDocumentSyncOutcome
} from './lsp-stale-save-capability'
import {
  dispatchClientSyncOrRebuildGap,
  settleLiveClientDocumentSyncResult
} from './lsp-document-gap-rebuild'
export { trackClientOpenDocument, untrackClientOpenDocument }
export {
  createPerServerSyncCapabilityAccessors,
  executeClientEnsureSession,
  executeTargetedClientRequest
} from './lsp-targeted-client-request'

export type LspFencedRouteCall = <TResult>(
  route: HostRoute,
  method: string,
  params: unknown,
  callOptions?: LspRequestCallOptions
) => Promise<TResult>

export function createWireDocumentSyncDispatcher(deps: {
  call: LspFencedRouteCall
  observedSessionReceiptHosts: Set<string>
  observedLegacyBatchHosts: Set<string>
  supportsPerServerDocumentSync?: (route: HostRoute) => boolean | Promise<boolean>
}) {
  return async (
    route: HostRoute,
    params: LspSyncDocumentParams,
    callOptions?: LspRequestCallOptions,
    preferNonBlocking?: boolean
  ): Promise<LspSyncDocumentResult> => {
    const hostKey = hostRouteKey(route)
    const wantsNonBlocking =
      Boolean(preferNonBlocking || deps.observedSessionReceiptHosts.has(hostKey)) &&
      !deps.observedLegacyBatchHosts.has(hostKey) &&
      params.nonBlocking === undefined &&
      (params.syncKind === 'open' || params.syncKind === 'change')
    let canSendNonBlocking = false
    if (wantsNonBlocking) {
      const cached = peekRouteSupportsPerServerDocumentSync(
        route,
        deps.supportsPerServerDocumentSync
      )
      assertPreSendSyncViable(callOptions)
      canSendNonBlocking =
        cached !== null
          ? cached
          : (await resolveRoutePerServerDocumentSyncOutcome(
              route,
              deps.supportsPerServerDocumentSync
            )) === 'supported'
      assertPreSendSyncViable(callOptions)
    }
    const wireParams = canSendNonBlocking ? { ...params, nonBlocking: true } : params
    const result = await deps.call<LspSyncDocumentResult>(
      route,
      'lsp.syncDocument',
      wireParams,
      callOptions
    )
    if (result?.sessionReceipts) {
      deps.observedSessionReceiptHosts.add(hostKey)
      deps.observedLegacyBatchHosts.delete(hostKey)
    } else if (
      result &&
      Array.isArray(result.syncedSessions) &&
      !deps.observedSessionReceiptHosts.has(hostKey)
    ) {
      deps.observedLegacyBatchHosts.add(hostKey)
    }
    return result
  }
}

export async function executeClientDocumentSync(deps: {
  route: HostRoute
  params: LspSyncDocumentParams
  syncOptions?: LspSyncDocumentCallOptions
  openDocuments: LspOpenDocumentRegistry
  sessionStore: LspSessionStateStore
  syncTracker: LspDocumentSyncTracker
  recoveryCoordinator: LspHostRecoveryCoordinator
  sendQueue: ClientDocumentSendQueue
  dispatchWireSync: ReturnType<typeof createWireDocumentSyncDispatcher>
  supportsStaleSaveVersion?: (route: HostRoute) => boolean | Promise<boolean>
}): Promise<LspSyncDocumentResult> {
  const { route, params, syncOptions, openDocuments, sessionStore, syncTracker } = deps
  const { recoveryCoordinator } = deps
  const checkCancelled = (): void => {
    if (syncOptions?.token?.isCancellationRequested || syncOptions?.signal?.aborted) {
      throw createRuntimeRpcAbortError()
    }
  }
  checkCancelled()
  recoveryCoordinator.ensureHostWatched(route)
  const fence = captureHostIdentityFence(route)
  const docKey = makeTrackedLspDocumentKey(route, params.documentUri)
  const turn = params.syncKind === 'await' ? null : deps.sendQueue.acquireTurn(docKey)
  let leaseGeneration: number | undefined
  let recordedSentVersion: number | undefined
  let wireSendSeq: number | undefined
  try {
    const decision = await recordAndGateLspDocumentSync({
      openDocuments,
      route,
      syncParams: params,
      syncOptions,
      fence,
      customCheck: deps.supportsStaleSaveVersion,
      onOpenOrClose: () => sessionStore.notifyExternalScopeChanged()
    })
    if (!decision.shouldSend) {
      return { syncedSessions: [] }
    }
    checkCancelled()
    leaseGeneration = decision.leaseGeneration
    const { sentVersion } = decision
    recordedSentVersion = sentVersion
    if (params.syncKind === 'close') {
      recoveryCoordinator.noteDocumentClosed(route, params.documentUri)
      syncTracker.noteDocumentClosed(route, params.documentUri, syncOptions?.leaseGeneration)
    } else if (params.syncKind === 'save') {
      recoveryCoordinator.withHostPairCtx(route, false, (ctx) =>
        noteLegacySaveQueuedAfterOpen(ctx, {
          syncParams: params,
          syncOptions,
          leaseGeneration,
          sentVersion,
          fence
        })
      )
    } else if (
      (params.syncKind === 'open' || params.syncKind === 'change') &&
      leaseGeneration !== undefined
    ) {
      recoveryCoordinator.abortSupersededDocumentResync(
        route,
        params.documentUri,
        leaseGeneration,
        sentVersion
      )
      syncTracker.noteDocumentRegistered({
        route,
        documentUri: params.documentUri,
        leaseGeneration,
        version: sentVersion,
        fence,
        isOpen: params.syncKind === 'open'
      })
    }
    await turn?.waitTurn()
    checkCancelled()
    if (!isHostIdentityFenceCurrent(fence)) {
      throw new HostRouteUnverifiableError('lsp.syncDocument')
    }
    const capturedLeaseGen = leaseGeneration
    const wireOptions: LspRequestCallOptions = {
      timeoutMs: syncOptions?.timeoutMs,
      expectedFence: fence,
      ...(params.syncKind === 'await'
        ? { token: syncOptions?.token, signal: syncOptions?.signal }
        : {
            ...(syncOptions?.signal ? { preSendSignal: syncOptions.signal } : {}),
            beforeWireSend: () => {
              checkCancelled()
              if (
                params.syncKind !== 'close' &&
                capturedLeaseGen !== undefined &&
                openDocuments.getOpenGeneration(route, params.documentUri) !== capturedLeaseGen
              ) {
                if (params.syncKind === 'open') {
                  deps.sendQueue.markInitialOpenSkipped(capturedLeaseGen)
                }
                throw new LspSyncSkippedBeforeSendError()
              }
              const closingGen = syncOptions?.leaseGeneration ?? capturedLeaseGen
              if (
                params.syncKind === 'close' &&
                closingGen !== undefined &&
                deps.sendQueue.consumeInitialOpenSkipped(closingGen)
              ) {
                throw new LspSyncSkippedBeforeSendError()
              }
              wireSendSeq = deps.sendQueue.nextWireSendSeq()
              const dispatchedSeq = wireSendSeq
              if (params.syncKind === 'save') {
                recoveryCoordinator.withHostPairCtx(route, false, (ctx) =>
                  noteLegacySaveWireDispatched(
                    ctx,
                    params.documentUri,
                    capturedLeaseGen,
                    sentVersion,
                    dispatchedSeq
                  )
                )
              }
              if (turn) {
                queueMicrotask(() => turn.releaseTurn())
              }
            }
          })
    }
    const dispatched = await dispatchClientSyncOrRebuildGap({
      route,
      params,
      syncOptions,
      openDocuments,
      recoveryCoordinator,
      sendQueue: deps.sendQueue,
      getDispatchedWireSeq: () => wireSendSeq,
      capturedLeaseGen,
      sentVersion,
      fence,
      checkCancelled,
      wireOptions,
      preferNonBlocking:
        syncOptions?.nonBlocking === true || syncOptions?.leaseGeneration !== undefined,
      dispatchWireSync: deps.dispatchWireSync
    })
    if (
      params.syncKind !== 'close' &&
      leaseGeneration !== undefined &&
      openDocuments.getOpenGeneration(route, params.documentUri) === leaseGeneration
    ) {
      settleLiveClientDocumentSyncResult({
        route,
        documentUri: params.documentUri,
        leaseGeneration,
        requestedVersion: sentVersion,
        dispatched,
        openDocuments,
        recoveryCoordinator,
        syncTracker
      })
    }
    return dispatched.result
  } catch (error) {
    if (params.syncKind === 'save') {
      recoveryCoordinator.withHostPairCtx(route, false, (ctx) =>
        noteLegacySaveAbortedOrFailed(ctx, params.documentUri, leaseGeneration, recordedSentVersion)
      )
    }
    if (error instanceof LspSyncSkippedBeforeSendError) {
      return { syncedSessions: [] }
    }
    if (params.syncKind === 'open' && !isHostIdentityContinued(fence)) {
      openDocuments.untrack(route, params.documentUri, leaseGeneration)
      syncTracker.noteDocumentClosed(route, params.documentUri, leaseGeneration)
      sessionStore.notifyExternalScopeChanged()
    } else if (
      (params.syncKind === 'open' || params.syncKind === 'change') &&
      leaseGeneration !== undefined &&
      isHostIdentityContinued(fence)
    ) {
      openDocuments.setNeedsLeaseRebuild(route, params.documentUri, leaseGeneration, true)
    }
    throw error
  } finally {
    turn?.releaseTurn()
  }
}
