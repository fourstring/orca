import {
  captureHostIdentityFence,
  isHostIdentityContinued,
  type HostIdentityFence
} from '../rpc/environment-revisions/host-identity-fence'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import { bridgeLspCancellation } from './lsp-cancellation-bridge'
import { evaluateDocumentReadyWaiter } from './lsp-document-ready-evaluator'
import { hasPendingDocumentSyncServers } from './lsp-document-sync-background-await'
import type { MutableTrackedDocSyncEntry } from './lsp-document-sync-mutations'
import type {
  LspAwaitDocumentReadyParams,
  LspAwaitDocumentReadyResult,
  LspDocumentSyncChangeReason,
  RequestStampPlan,
  SentServerStampExpectation
} from './lsp-document-sync-types'
import type { EvaluableDocSyncEntry } from './lsp-document-ready-evaluator'
import {
  hostRouteKey,
  makeTrackedLspDocumentKey,
  type LspOpenDocumentRegistry
} from './lsp-open-document-registry'
import type { LspSessionStateStore } from './lsp-session-state-store'

const DEFAULT_AWAIT_READY_TIMEOUT_MS = 15_000

export function buildEntryRequestStampPlan(
  entry: EvaluableDocSyncEntry | undefined,
  serverId?: string
): RequestStampPlan {
  if (!entry) {
    return {
      hasTrackedEntry: false,
      hasAuthoritativeReceipt: false,
      receivedExactServerReceipt: false,
      hasConfirmedWithoutStamp: false,
      precision: null,
      expectations: [],
      unconfirmedExactServers: []
    }
  }
  const expectations: SentServerStampExpectation[] = []
  const unconfirmedExactServers: { serverId: string; sessionKey: string }[] = []
  let hasConfirmedWithoutStamp = false
  for (const server of entry.servers.values()) {
    if (serverId && server.serverId !== serverId) {
      continue
    }
    if (server.synced && server.confirmedVersion === entry.targetVersion) {
      if (server.documentStamp) {
        expectations.push({
          sessionKey: server.sessionKey,
          serverId: server.serverId,
          serviceGeneration: server.serviceGeneration,
          documentStamp: server.documentStamp,
          leaseGeneration: entry.leaseGeneration,
          targetVersion: entry.targetVersion
        })
      } else {
        hasConfirmedWithoutStamp = true
      }
    } else if (entry.precision === 'exact-content' && server.precision === 'exact-content') {
      unconfirmedExactServers.push({ serverId: server.serverId, sessionKey: server.sessionKey })
    }
  }
  if (!serverId && unconfirmedExactServers.length > 0 && expectations.length === 0) {
    hasConfirmedWithoutStamp = false
  }
  return {
    hasTrackedEntry: true,
    hasAuthoritativeReceipt: entry.hasAuthoritativeReceipt,
    receivedExactServerReceipt: entry.receivedExactServerReceipt,
    hasConfirmedWithoutStamp,
    precision: entry.precision,
    expectations,
    unconfirmedExactServers
  }
}

export function applyHostRecoveryUnconfirmedTransition(params: {
  hostKey: string
  failedDocKeys?: ReadonlySet<string>
  deferredDocKeys?: ReadonlySet<string>
  recoveringHosts: Set<string>
  entries: Iterable<MutableTrackedDocSyncEntry>
  emit: (
    entry: MutableTrackedDocSyncEntry,
    reason: LspDocumentSyncChangeReason,
    changedServerIds: readonly string[]
  ) => void
  ensureBackgroundAwait?: (entry: MutableTrackedDocSyncEntry) => void
  wakeWaiters: () => void
}): void {
  if (!params.recoveringHosts.delete(params.hostKey)) {
    return
  }
  const failedSet = params.failedDocKeys
  const deferredSet = params.deferredDocKeys
  const hasPartialOutcome = Boolean(
    (failedSet && failedSet.size > 0) || (deferredSet && deferredSet.size > 0)
  )
  for (const entry of params.entries) {
    if (entry.hostKey === params.hostKey) {
      entry.fence = captureHostIdentityFence(entry.route)
      if (deferredSet?.has(entry.docKey)) {
        continue
      }
      if (hasPartialOutcome && !failedSet?.has(entry.docKey)) {
        entry.progressEpoch += 1
        entry.awaitAttemptsForVersion = 0
        entry.awaitSettledEpoch = null
        entry.awaitDeadlineAt = Date.now() + DEFAULT_AWAIT_READY_TIMEOUT_MS
        params.emit(entry, 'host-reconnected', [])
        if (!entry.hasAuthoritativeReceipt || hasPendingDocumentSyncServers(entry)) {
          params.ensureBackgroundAwait?.(entry)
        }
        continue
      }
      entry.hasAuthoritativeReceipt = true
      entry.terminalUnavailableReason ??= 'sync_unconfirmed'
      entry.progressEpoch += 1
      entry.awaitSettledEpoch = entry.progressEpoch
      params.emit(entry, 'server-invalidated', [])
    }
  }
  params.wakeWaiters()
}

export function markTrackedDocSyncUnconfirmed(params: {
  entry: MutableTrackedDocSyncEntry | undefined
  leaseGeneration: number
  expectedVersion: number
  emit: (
    entry: MutableTrackedDocSyncEntry,
    reason: LspDocumentSyncChangeReason,
    changedServerIds: readonly string[]
  ) => void
}): void {
  const { entry } = params
  if (
    !entry ||
    entry.leaseGeneration !== params.leaseGeneration ||
    entry.targetVersion !== params.expectedVersion
  ) {
    return
  }
  entry.hasAuthoritativeReceipt = true
  entry.terminalUnavailableReason ??= 'sync_unconfirmed'
  entry.progressEpoch += 1
  entry.awaitSettledEpoch = entry.progressEpoch
  params.emit(entry, 'server-invalidated', [])
}

export async function runAwaitDocumentReady(deps: {
  params: LspAwaitDocumentReadyParams
  isDisposed: () => boolean
  entries: Map<string, MutableTrackedDocSyncEntry>
  recoveringHosts: Set<string>
  waiterWakers: Set<() => void>
  openDocuments: LspOpenDocumentRegistry
  sessionStore: LspSessionStateStore
  noteDocumentRegistered: (reg: {
    route: HostRoute
    documentUri: string
    leaseGeneration: number
    version: number
    fence: HostIdentityFence
    isOpen: boolean
  }) => void
  ensureBackgroundAwait: (entry: MutableTrackedDocSyncEntry) => void
  onWaiterFinished?: (docKey: string, leaseGeneration: number, cancelled: boolean) => void
}): Promise<LspAwaitDocumentReadyResult> {
  const { params } = deps
  if (deps.isDisposed()) {
    return { status: 'cancelled', reason: 'client_disposed' }
  }
  if (params.token?.isCancellationRequested) {
    return { status: 'cancelled', reason: 'token_cancelled' }
  }
  if (params.signal?.aborted) {
    return { status: 'cancelled', reason: 'signal_aborted' }
  }
  const initialDoc = deps.openDocuments.getDocument(params.route, params.documentUri)
  const initialGen = deps.openDocuments.getOpenGeneration(params.route, params.documentUri)
  if (!initialDoc || initialGen === undefined) {
    return params.expectedLeaseGeneration !== undefined
      ? { status: 'cancelled', reason: 'lease_closed' }
      : { status: 'unavailable', reason: 'untracked_document' }
  }
  if (
    params.expectedLeaseGeneration !== undefined &&
    initialGen !== params.expectedLeaseGeneration
  ) {
    return { status: 'cancelled', reason: 'lease_closed' }
  }
  const boundGen = initialGen
  const boundVersion = params.expectedVersion ?? initialDoc.version
  if (initialDoc.version !== boundVersion) {
    return { status: 'cancelled', reason: 'version_superseded' }
  }
  const initialFence = captureHostIdentityFence(params.route)
  if (!isHostIdentityContinued(initialFence)) {
    return { status: 'unavailable', reason: 'host_identity_changed' }
  }
  const docKey = makeTrackedLspDocumentKey(params.route, params.documentUri)
  let entry = deps.entries.get(docKey)
  if (!entry || entry.leaseGeneration !== boundGen) {
    deps.noteDocumentRegistered({
      route: params.route,
      documentUri: params.documentUri,
      leaseGeneration: boundGen,
      version: boundVersion,
      fence: initialFence,
      isOpen: true
    })
    entry = deps.entries.get(docKey)!
  }
  const evaluate = (): LspAwaitDocumentReadyResult | null =>
    evaluateDocumentReadyWaiter({
      params,
      boundGen,
      boundVersion,
      initialFence,
      entry: deps.entries.get(docKey),
      hostRecovering: deps.recoveringHosts.has(hostRouteKey(params.route)),
      openDocuments: deps.openDocuments,
      sessionStore: deps.sessionStore
    })
  const immediate = evaluate()
  if (immediate) {
    return immediate
  }
  const timeoutMs = params.timeoutMs ?? DEFAULT_AWAIT_READY_TIMEOUT_MS
  const now = Date.now()
  if (entry.awaitDeadlineAt <= now) {
    entry.awaitDeadlineAt = now + timeoutMs
  }
  deps.ensureBackgroundAwait(entry)

  const bridge =
    params.token || params.signal
      ? bridgeLspCancellation({ token: params.token, signal: params.signal })
      : null
  return new Promise<LspAwaitDocumentReadyResult>((resolve) => {
    let settled = false
    const finish = (outcome: LspAwaitDocumentReadyResult): void => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        deps.waiterWakers.delete(check)
        unsubSessions()
        bridge?.signal.removeEventListener('abort', onAbort)
        bridge?.dispose()
        if (deps.waiterWakers.size === 0) {
          const cur = deps.entries.get(docKey)
          if (
            cur &&
            cur.leaseGeneration === boundGen &&
            (outcome.status === 'cancelled' ||
              (cur.hasAuthoritativeReceipt && !hasPendingDocumentSyncServers(cur)))
          ) {
            cur.waitAbort?.abort()
          }
        }
        deps.onWaiterFinished?.(docKey, boundGen, outcome.status === 'cancelled')
        resolve(outcome)
      }
    }
    const check = (): void => {
      if (!settled) {
        if (deps.isDisposed()) {
          finish({ status: 'cancelled', reason: 'client_disposed' })
          return
        }
        const next = evaluate()
        if (next) {
          finish(next)
          return
        }
        const cur = deps.entries.get(docKey)
        if (cur && cur.leaseGeneration === boundGen) {
          deps.ensureBackgroundAwait(cur)
        }
      }
    }
    const onAbort = (): void =>
      finish({
        status: 'cancelled',
        reason: params.token?.isCancellationRequested ? 'token_cancelled' : 'signal_aborted'
      })
    const timer = setTimeout(() => finish({ status: 'unavailable', reason: 'timeout' }), timeoutMs)
    deps.waiterWakers.add(check)
    const unsubSessions = deps.sessionStore.subscribeSessions(check)
    bridge?.signal.addEventListener('abort', onAbort, { once: true })
    check()
  })
}
