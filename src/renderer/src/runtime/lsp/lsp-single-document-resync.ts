import type {
  LspSyncDocumentParams,
  LspSyncDocumentResult
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  createRuntimeRpcAbortError,
  RuntimeRpcDeadlineError
} from '../rpc/calls/abortable-runtime-environment-call'
import { HostRouteUnverifiableError } from '../rpc/calls/host-route-call'
import {
  captureHostIdentityFence,
  isHostIdentityContinued,
  isHostIdentityFenceCurrent,
  type HostIdentityFence
} from '../rpc/environment-revisions/host-identity-fence'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import type { LspRequestCallOptions } from './lsp-cancellation-bridge'
import {
  canSkipConfirmedDocReplay,
  isTrackerSnapshotConfirmedAtVersion
} from './lsp-control-connection-watcher'
import {
  clearInvalidatedCoordinatorHost,
  settleSingleDocReplayResult
} from './lsp-document-lease-coverage'
import type { LspDocumentSyncTracker } from './lsp-document-sync-tracker'
import {
  hostRouteKey,
  makeTrackedLspDocumentKey,
  type LspOpenDocumentRegistry
} from './lsp-open-document-registry'
import { replaySingleTrackedLspOpenDocument } from './lsp-open-document-replay'
import type {
  LspEventListener,
  LspEventSubscribeOptions,
  LspResyncTrackedDocumentOptions
} from './lsp-runtime-client-types'

export {
  canSkipConfirmedDocReplay,
  clearInvalidatedCoordinatorHost,
  isTrackerSnapshotConfirmedAtVersion
}

export function registerClientLspEventSubscriber(params: {
  eventListeners: Set<{ hostKey: string | null; listener: LspEventListener }>
  listener: LspEventListener
  subscribeOptions?: LspEventSubscribeOptions
  ensureWatchedAndStreamed: (route: HostRoute) => void
}): () => void {
  const hostKey = params.subscribeOptions?.route
    ? hostRouteKey(params.subscribeOptions.route)
    : null
  const entry = { hostKey, listener: params.listener }
  params.eventListeners.add(entry)
  if (params.subscribeOptions?.route) {
    params.ensureWatchedAndStreamed(params.subscribeOptions.route)
  }
  return () => void params.eventListeners.delete(entry)
}

const SINGLE_DOC_RESYNC_TIMEOUT_MS = 15_000

export type FreshSyncedDocStamp = {
  gen: number
  version: number
  dirty?: boolean
  text?: string
  epoch: number
  fence: HostIdentityFence
}

export type InFlightDocResync = {
  hostKey: string
  docKey: string
  leaseGeneration: number
  expectedVersion: number
  superseded: boolean
  timedOut: boolean
  promise: Promise<void>
  abort: AbortController
  activeWaiters: number
}

export function abortSupersededInFlightDocResyncs(
  inFlightDocResyncs: ReadonlyMap<string, InFlightDocResync>,
  route: HostRoute,
  documentUri: string,
  activeLeaseGeneration?: number,
  activeVersion?: number
): void {
  const docKey = makeTrackedLspDocumentKey(route, documentUri)
  inFlightDocResyncs.forEach((f) => {
    const mismatch =
      activeLeaseGeneration === undefined ||
      f.leaseGeneration !== activeLeaseGeneration ||
      (activeVersion !== undefined && f.expectedVersion !== activeVersion)
    if (f.docKey === docKey && mismatch) {
      f.superseded = true
      f.abort.abort()
    }
  })
}

export async function executeCoalescedSingleDocResync(deps: {
  isDisposed: () => boolean
  isHostActive: () => boolean
  isHostRecovering: () => boolean
  getCurrentDropEpoch: () => number
  getBaselineFence: () => HostIdentityFence
  invalidateHost: () => void
  inFlightDocResyncs: Map<string, InFlightDocResync>
  openDocuments: LspOpenDocumentRegistry
  syncTracker: LspDocumentSyncTracker
  sendSync: (
    route: HostRoute,
    params: LspSyncDocumentParams,
    callOptions?: LspRequestCallOptions
  ) => Promise<LspSyncDocumentResult>
  onConfirmedReplay: (params: {
    documentUri: string
    leaseGeneration: number
    sentVersion: number
    dirty: boolean
    text: string | undefined
    confirmed: boolean
    fence: HostIdentityFence
  }) => void
  route: HostRoute
  documentUri: string
  options: LspResyncTrackedDocumentOptions
}): Promise<void> {
  const { route, documentUri, options } = deps
  if (deps.isDisposed()) {
    return
  }
  if (options.signal?.aborted) {
    throw createRuntimeRpcAbortError()
  }
  const fence = captureHostIdentityFence(route)
  if (!isHostIdentityContinued(deps.getBaselineFence()) || !isHostIdentityContinued(fence)) {
    deps.invalidateHost()
    throw new HostRouteUnverifiableError('lsp.syncDocument')
  }
  if (deps.isHostRecovering()) {
    return
  }
  const hostKey = hostRouteKey(route)
  const docKey = makeTrackedLspDocumentKey(route, documentUri)
  const coalesceKey = `${docKey}\0${options.leaseGeneration}\0${options.expectedVersion}`
  let flight = deps.inFlightDocResyncs.get(coalesceKey)
  if (!flight) {
    const startEpoch = deps.getCurrentDropEpoch()
    const abort = new AbortController()
    let created: InFlightDocResync | null = null
    const timer = setTimeout(() => {
      if (created) {
        created.timedOut = true
      }
      abort.abort()
    }, SINGLE_DOC_RESYNC_TIMEOUT_MS)
    const promise = runCoalescedAttempt(
      deps,
      fence,
      startEpoch,
      () => created,
      abort.signal
    ).finally(() => {
      clearTimeout(timer)
      if (deps.inFlightDocResyncs.get(coalesceKey) === created) {
        deps.inFlightDocResyncs.delete(coalesceKey)
      }
    })
    created = {
      hostKey,
      docKey,
      leaseGeneration: options.leaseGeneration,
      expectedVersion: options.expectedVersion,
      superseded: false,
      timedOut: false,
      promise,
      abort,
      activeWaiters: 0
    }
    flight = created
    deps.inFlightDocResyncs.set(coalesceKey, flight)
  }
  flight.activeWaiters += 1
  if (!options.signal) {
    try {
      await flight.promise
      return
    } finally {
      flight.activeWaiters = Math.max(0, flight.activeWaiters - 1)
    }
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      flight.activeWaiters = Math.max(0, flight.activeWaiters - 1)
      if (flight.activeWaiters === 0) {
        flight.abort.abort()
      }
      reject(createRuntimeRpcAbortError())
    }
    options.signal!.addEventListener('abort', onAbort, { once: true })
    flight.promise.then(
      () => {
        options.signal!.removeEventListener('abort', onAbort)
        flight.activeWaiters = Math.max(0, flight.activeWaiters - 1)
        resolve()
      },
      (err) => {
        options.signal!.removeEventListener('abort', onAbort)
        flight.activeWaiters = Math.max(0, flight.activeWaiters - 1)
        reject(err)
      }
    )
  })
}

async function runCoalescedAttempt(
  deps: Parameters<typeof executeCoalescedSingleDocResync>[0],
  fence: HostIdentityFence,
  startEpoch: number,
  getFlight: () => InFlightDocResync | null,
  signal: AbortSignal
): Promise<void> {
  const { route, documentUri, options } = deps
  if (
    deps.isDisposed() ||
    !deps.isHostActive() ||
    deps.isHostRecovering() ||
    deps.getCurrentDropEpoch() !== startEpoch
  ) {
    return
  }
  if (!isHostIdentityContinued(deps.getBaselineFence()) || !isHostIdentityFenceCurrent(fence)) {
    if (!isHostIdentityContinued(deps.getBaselineFence())) {
      deps.invalidateHost()
    }
    throw new HostRouteUnverifiableError('lsp.syncDocument')
  }
  try {
    const outcome = await replaySingleTrackedLspOpenDocument({
      openDocuments: deps.openDocuments,
      route,
      documentUri,
      fence,
      expectedLeaseGeneration: options.leaseGeneration,
      expectedVersion: options.expectedVersion,
      signal,
      isVersionAlreadyConfirmed: (gen, ver) =>
        isTrackerSnapshotConfirmedAtVersion(deps.syncTracker, route, documentUri, gen, ver),
      hasAuthoritativeSyncAtVersion: (gen, ver) =>
        deps.syncTracker.hasAuthoritativeSyncAtVersion(route, documentUri, gen, ver),
      sendSync: (syncParams, replayGuard) =>
        deps.sendSync(route, syncParams, {
          timeoutMs: SINGLE_DOC_RESYNC_TIMEOUT_MS,
          preSendSignal: signal,
          expectedFence: fence,
          replayGuard
        }),
      onDocumentReplayed: (replayed) => {
        if (
          signal.aborted ||
          deps.isHostRecovering() ||
          deps.getCurrentDropEpoch() !== startEpoch
        ) {
          return
        }
        settleSingleDocReplayResult({
          route,
          openDocuments: deps.openDocuments,
          syncTracker: deps.syncTracker,
          fence,
          onConfirmedReplay: deps.onConfirmedReplay,
          ...replayed
        })
      }
    })
    if (outcome === 'fence_lost') {
      throw new HostRouteUnverifiableError('lsp.syncDocument')
    }
  } catch (err) {
    const flight = getFlight()
    if (flight?.timedOut) {
      throw new RuntimeRpcDeadlineError('lsp.syncDocument')
    }
    if (flight?.superseded) {
      return
    }
    throw err
  }
}
