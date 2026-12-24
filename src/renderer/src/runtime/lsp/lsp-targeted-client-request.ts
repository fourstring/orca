import type {
  LspEnsureSessionParams,
  LspEnsureSessionResult,
  LspRequestParams,
  LspRequestResponseItem,
  LspRequestResult,
  LspStatusListResult
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { translate } from '@/i18n/i18n'
import { createRuntimeRpcAbortError } from '../rpc/calls/abortable-runtime-environment-call'
import { HostRouteUnverifiableError } from '../rpc/calls/host-route-call'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import type { LspRequestCallOptions } from './lsp-cancellation-bridge'
import { buildEntryRequestStampPlan } from './lsp-document-ready-waiter'
import type { LspDocumentSyncTracker } from './lsp-document-sync-tracker'
import type { LspHostRecoveryCoordinator } from './lsp-host-recovery-coordinator'
import { hostRouteKey } from './lsp-open-document-registry'
import type { LspFencedRouteCall } from './lsp-runtime-client-sync-flow'
import type { LspSessionStateStore } from './lsp-session-state-store'
import {
  peekRouteSupportsPerServerDocumentSync,
  peekRouteSupportsPersistentControlLeases,
  resolveRoutePerServerDocumentSyncOutcome,
  resolveRouteSupportsPerServerDocumentSync
} from './lsp-stale-save-capability'

export { buildEntryRequestStampPlan }

export async function executeClientEnsureSession(deps: {
  call: LspFencedRouteCall
  recoveryCoordinator: LspHostRecoveryCoordinator
  sessionStore: LspSessionStateStore
  route: HostRoute
  params: LspEnsureSessionParams
  callOptions?: LspRequestCallOptions
}): Promise<LspEnsureSessionResult> {
  const { call, recoveryCoordinator, sessionStore, route, params, callOptions } = deps
  recoveryCoordinator.ensureHostWatched(route)
  try {
    const result = await call<LspEnsureSessionResult>(
      route,
      'lsp.ensureSession',
      params,
      callOptions
    )
    sessionStore.upsertSessions(hostRouteKey(route), result.sessions)
    return result
  } catch (error) {
    if (
      !(error instanceof HostRouteUnverifiableError) &&
      !callOptions?.signal?.aborted &&
      !callOptions?.token?.isCancellationRequested
    ) {
      void call<LspStatusListResult>(route, 'lsp.statusList', {
        ...(params.worktree ? { worktree: params.worktree } : {}),
        ...(params.folderPath ? { folderPath: params.folderPath } : {}),
        filePath: params.filePath
      })
        .then((snapshot) => sessionStore.upsertSessions(hostRouteKey(route), snapshot.sessions))
        .catch(() => undefined)
    }
    throw error
  }
}

export function createPerServerSyncCapabilityAccessors(
  observedLegacyBatchHosts: ReadonlySet<string>,
  custom?: (route: HostRoute) => boolean | Promise<boolean>
) {
  return {
    peek: (route: HostRoute): boolean | null =>
      observedLegacyBatchHosts.has(hostRouteKey(route))
        ? false
        : peekRouteSupportsPerServerDocumentSync(route, custom),
    resolveOutcome: (route: HostRoute): Promise<'supported' | 'unsupported' | 'probe_failed'> =>
      observedLegacyBatchHosts.has(hostRouteKey(route))
        ? Promise.resolve('unsupported')
        : resolveRoutePerServerDocumentSyncOutcome(route, custom),
    check: (route: HostRoute): boolean | Promise<boolean> => {
      if (observedLegacyBatchHosts.has(hostRouteKey(route))) {
        return false
      }
      return custom
        ? custom(route)
        : (peekRouteSupportsPerServerDocumentSync(route) ??
            resolveRouteSupportsPerServerDocumentSync(route))
    }
  }
}

function isDocumentStampMismatchError(
  error: { code: number; data?: unknown } | undefined
): boolean {
  if (!error || error.code !== -32_802 || typeof error.data !== 'object' || error.data === null) {
    return false
  }
  return 'reason' in error.data && error.data.reason === 'document_stamp_mismatch'
}

function makeUnconfirmedMismatchResponse(
  serverId: string,
  sessionKey: string
): LspRequestResponseItem {
  return {
    serverId,
    sessionKey,
    result: null,
    error: {
      code: -32_802,
      message: translate(
        'editor.lsp.documentStateUnconfirmed',
        'The language server has not confirmed the document state.'
      ),
      data: { reason: 'document_stamp_mismatch' }
    }
  }
}

export async function executeTargetedClientRequest(deps: {
  call: LspFencedRouteCall
  syncTracker: LspDocumentSyncTracker
  peekPerServerSync: (route: HostRoute) => boolean | null
  resolvePerServerSyncOutcome: (
    route: HostRoute
  ) => Promise<'supported' | 'unsupported' | 'probe_failed'>
  route: HostRoute
  params: LspRequestParams
  callOptions?: LspRequestCallOptions
}): Promise<LspRequestResult> {
  const {
    call,
    syncTracker,
    peekPerServerSync,
    resolvePerServerSyncOutcome,
    route,
    params,
    callOptions
  } = deps
  let enforceStamps = false
  if (params.documentUri !== undefined && params.expectedServerStamps === undefined) {
    const docPlan = syncTracker.getRequestStampPlan(route, params.documentUri)
    const alreadyExactConfirmed =
      docPlan.receivedExactServerReceipt ||
      docPlan.expectations.length > 0 ||
      docPlan.unconfirmedExactServers.length > 0
    const isPureLegacyBatch =
      docPlan.hasTrackedEntry && docPlan.precision === 'legacy-batch' && !alreadyExactConfirmed
    if (docPlan.hasTrackedEntry && !isPureLegacyBatch) {
      if (peekRouteSupportsPersistentControlLeases(route) === false) {
        if (alreadyExactConfirmed) {
          throw new Error(
            'Unable to verify persistent control lease for confirmed document request'
          )
        }
      } else {
        let cap = peekPerServerSync(route)
        if (cap === false && alreadyExactConfirmed) {
          throw new Error(
            'Unable to verify per-server LSP document sync capability for confirmed document request'
          )
        }
        if (cap === null) {
          const outcome = await resolvePerServerSyncOutcome(route)
          if (outcome === 'probe_failed') {
            if (!alreadyExactConfirmed) {
              throw new Error(
                'Unable to verify per-server LSP document sync capability for document request'
              )
            }
            cap = true
          } else if (outcome === 'unsupported') {
            if (alreadyExactConfirmed) {
              throw new Error(
                'Unable to verify per-server LSP document sync capability for confirmed document request'
              )
            }
            cap = false
          } else {
            cap = true
          }
        }
        enforceStamps = cap === true
      }
    }
  }

  const dispatchOne = async (serverId?: string): Promise<LspRequestResult> => {
    const withServer = serverId ? { ...params, serverId } : params
    if (!enforceStamps || !params.documentUri) {
      return call<LspRequestResult>(route, 'lsp.request', withServer, callOptions)
    }
    const effectiveServerId = serverId ?? params.serverId
    const plan = syncTracker.getRequestStampPlan(route, params.documentUri, effectiveServerId)
    if (plan.expectations.length === 0 && !plan.hasConfirmedWithoutStamp) {
      if (plan.unconfirmedExactServers.length > 0) {
        return {
          responses: plan.unconfirmedExactServers.map((s) =>
            makeUnconfirmedMismatchResponse(s.serverId, s.sessionKey)
          )
        }
      }
      if (!plan.hasAuthoritativeReceipt) {
        return {
          responses: [makeUnconfirmedMismatchResponse(effectiveServerId ?? 'unknown', '')]
        }
      }
      return { responses: [] }
    }
    const wireParams =
      plan.expectations.length > 0
        ? {
            ...withServer,
            expectedServerStamps: plan.expectations.map(
              ({ sessionKey, serverId: sid, serviceGeneration, documentStamp }) => ({
                sessionKey,
                serverId: sid,
                serviceGeneration,
                documentStamp
              })
            )
          }
        : withServer
    const result = await call<LspRequestResult>(route, 'lsp.request', wireParams, callOptions)
    if (plan.expectations.length > 0) {
      const mismatched = plan.expectations.filter((exp) =>
        result.responses.some(
          (resp) =>
            isDocumentStampMismatchError(resp.error) &&
            resp.serverId === exp.serverId &&
            (!resp.sessionKey || resp.sessionKey === exp.sessionKey)
        )
      )
      if (mismatched.length > 0) {
        syncTracker.invalidateMatchingServerStamps(route, params.documentUri, mismatched)
      }
    }
    return result
  }

  const targetServerIds = callOptions?.targetServerIds
  if (!targetServerIds || params.serverId) {
    return dispatchOne()
  }
  if (targetServerIds.length === 0) {
    return { responses: [] }
  }
  if (targetServerIds.length === 1) {
    return dispatchOne(targetServerIds[0])
  }
  const settled = await Promise.allSettled(targetServerIds.map((serverId) => dispatchOne(serverId)))
  if (callOptions?.token?.isCancellationRequested || callOptions?.signal?.aborted) {
    const rejected = settled.find(
      (item): item is PromiseRejectedResult => item.status === 'rejected'
    )
    throw rejected?.reason ?? createRuntimeRpcAbortError()
  }
  const fenceFailure = settled.find(
    (item): item is PromiseRejectedResult =>
      item.status === 'rejected' && item.reason instanceof HostRouteUnverifiableError
  )
  if (fenceFailure) {
    throw fenceFailure.reason
  }
  const fulfilled = settled.filter(
    (item): item is PromiseFulfilledResult<LspRequestResult> => item.status === 'fulfilled'
  )
  if (fulfilled.length === 0) {
    const firstRejected = settled.find(
      (item): item is PromiseRejectedResult => item.status === 'rejected'
    )
    throw firstRejected?.reason ?? new Error('All targeted LSP requests failed')
  }
  return {
    responses: fulfilled.flatMap((item) => item.value.responses)
  }
}
