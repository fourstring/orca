import { sessionSupportsLspRequestMethod } from '../../../../shared/lsp/lsp-method-capability-match'
import {
  isHostIdentityContinued,
  type HostIdentityFence
} from '../rpc/environment-revisions/host-identity-fence'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import {
  inferServerIdFromSessionKey,
  type LspAwaitDocumentReadyParams,
  type LspAwaitDocumentReadyResult,
  type LspAwaitDocumentReadyUnavailableReason,
  type LspDocumentServerSyncState,
  type LspDocumentSyncChangeEvent,
  type LspDocumentSyncPrecision,
  type LspReadyDocumentSession
} from './lsp-document-sync-types'
import {
  hostRouteKey,
  makeTrackedLspDocumentKey,
  type LspOpenDocumentRegistry
} from './lsp-open-document-registry'
import type { LspSessionStateStore } from './lsp-session-state-store'
import {
  peekRouteSupportsPerServerDocumentSync,
  peekRouteSupportsPersistentControlLeases
} from './lsp-stale-save-capability'

const DEFAULT_AWAIT_READY_TIMEOUT_MS = 15_000

export type MutableTrackedDocSyncEntry = {
  docKey: string
  hostKey: string
  route: HostRoute
  documentUri: string
  leaseGeneration: number
  targetVersion: number
  fence: HostIdentityFence
  hasAuthoritativeReceipt: boolean
  receivedExactServerReceipt: boolean
  terminalUnavailableReason: LspAwaitDocumentReadyUnavailableReason | null
  precision: LspDocumentSyncPrecision
  serverOrder: string[]
  servers: Map<string, LspDocumentServerSyncState>
  progressEpoch: number
  awaitAttemptsForVersion: number
  awaitDeadlineAt: number
  awaitSettledEpoch: number | null
  waitAbort: AbortController | null
}

export type EvaluableDocSyncEntry = Omit<MutableTrackedDocSyncEntry, 'serverOrder' | 'servers'> & {
  serverOrder: readonly string[]
  servers: ReadonlyMap<string, LspDocumentServerSyncState>
}

export function buildRegisteredDocSyncEntry(params: {
  route: HostRoute
  documentUri: string
  leaseGeneration: number
  version: number
  fence: HostIdentityFence
  isOpen: boolean
  existing: MutableTrackedDocSyncEntry | undefined
  peekPerServerDocumentSync?: (route: HostRoute) => boolean | null
}): MutableTrackedDocSyncEntry {
  params.existing?.waitAbort?.abort()
  const oneShot = peekRouteSupportsPersistentControlLeases(params.route) === false
  const sameLeasePrev =
    !params.isOpen && params.existing?.leaseGeneration === params.leaseGeneration
      ? params.existing
      : undefined
  const receivedExactServerReceipt = Boolean(sameLeasePrev?.receivedExactServerReceipt)
  const cap = params.peekPerServerDocumentSync
    ? params.peekPerServerDocumentSync(params.route)
    : peekRouteSupportsPerServerDocumentSync(params.route)
  const precision: LspDocumentSyncPrecision =
    !receivedExactServerReceipt && cap === false ? 'legacy-batch' : 'exact-content'
  const servers = new Map<string, LspDocumentServerSyncState>()
  const serverOrder: string[] = []
  if (sameLeasePrev) {
    for (const key of sameLeasePrev.serverOrder) {
      const prev = sameLeasePrev.servers.get(key)
      if (prev) {
        serverOrder.push(key)
        servers.set(key, {
          ...prev,
          synced: false,
          confirmedVersion: undefined,
          documentStamp: undefined
        })
      }
    }
  }
  const nextEpoch = (params.existing?.progressEpoch ?? 0) + 1
  return {
    docKey: makeTrackedLspDocumentKey(params.route, params.documentUri),
    hostKey: hostRouteKey(params.route),
    route: params.route,
    documentUri: params.documentUri,
    leaseGeneration: params.leaseGeneration,
    targetVersion: params.version,
    fence: params.fence,
    hasAuthoritativeReceipt: oneShot,
    receivedExactServerReceipt,
    terminalUnavailableReason: oneShot ? 'sync_unconfirmed' : null,
    precision,
    serverOrder,
    servers,
    progressEpoch: nextEpoch,
    awaitAttemptsForVersion: 0,
    awaitDeadlineAt: Date.now() + DEFAULT_AWAIT_READY_TIMEOUT_MS,
    awaitSettledEpoch: oneShot || precision === 'legacy-batch' ? nextEpoch : null,
    waitAbort: null
  }
}

export function evaluateDocumentReadyWaiter(args: {
  params: LspAwaitDocumentReadyParams
  boundGen: number
  boundVersion: number
  initialFence: HostIdentityFence
  entry: EvaluableDocSyncEntry | undefined
  hostRecovering: boolean
  openDocuments: LspOpenDocumentRegistry
  sessionStore: LspSessionStateStore
}): LspAwaitDocumentReadyResult | null {
  const { params, boundGen, boundVersion, initialFence, entry, openDocuments, sessionStore } = args
  const doc = openDocuments.getDocument(params.route, params.documentUri)
  const currentGen = openDocuments.getOpenGeneration(params.route, params.documentUri)
  if (!doc || currentGen !== boundGen) {
    return { status: 'cancelled', reason: 'lease_closed' }
  }
  if (doc.version !== boundVersion) {
    return { status: 'cancelled', reason: 'version_superseded' }
  }
  const fence = entry?.fence ?? initialFence
  if (!isHostIdentityContinued(fence)) {
    return { status: 'unavailable', reason: 'host_identity_changed' }
  }
  if (peekRouteSupportsPersistentControlLeases(params.route) === false) {
    return { status: 'unavailable', reason: 'sync_unconfirmed' }
  }
  if (args.hostRecovering || !entry || entry.leaseGeneration !== boundGen) {
    return null
  }
  const scopeSessions = sessionStore.getSessionsForScope({
    route: params.route,
    filePath: params.filePath,
    languageId: params.languageId,
    ...(params.serverId ? { serverId: params.serverId } : {}),
    ...(params.isShadowDocument || doc.isShadowDocument ? { skipProjectRootContainment: true } : {})
  })
  const candidateKeys = [...entry.serverOrder]
  const seenKeys = new Set(candidateKeys)
  for (const session of scopeSessions) {
    if (!seenKeys.has(session.sessionKey)) {
      seenKeys.add(session.sessionKey)
      candidateKeys.push(session.sessionKey)
    }
  }
  const readySessions: LspReadyDocumentSession[] = []
  const pendingServerIds: string[] = []
  let sawSyncedUnsupportedMethod = false
  let sawErrorOrStopped = false
  let matchedCandidateCount = 0

  for (const sessionKey of candidateKeys) {
    const tracked = entry.servers.get(sessionKey)
    const snapshot = sessionStore.getSession(entry.hostKey, sessionKey)
    const serverId =
      snapshot?.serverId ?? tracked?.serverId ?? inferServerIdFromSessionKey(sessionKey)
    if (params.serverId && serverId !== params.serverId) {
      continue
    }
    matchedCandidateCount += 1
    const state = snapshot?.state ?? tracked?.state ?? 'starting'
    if (state === 'error' || state === 'stopped') {
      sawErrorOrStopped = true
      continue
    }
    const generationMatches =
      (snapshot?.serviceGeneration === undefined ||
        !tracked ||
        tracked.serviceGeneration === 0 ||
        snapshot.serviceGeneration === tracked.serviceGeneration) &&
      (tracked?.precision !== 'legacy-batch' ||
        tracked.restartCount === undefined ||
        snapshot?.restartCount === undefined ||
        snapshot.restartCount === tracked.restartCount)
    const isConfirmed =
      Boolean(tracked?.synced) && tracked?.confirmedVersion === boundVersion && generationMatches
    const isLiveState = state === 'ready' || (!params.requireReadyState && state === 'indexing')
    if (!isConfirmed || !isLiveState || !snapshot || !tracked) {
      pendingServerIds.push(serverId)
      continue
    }
    if (
      params.method &&
      !sessionSupportsLspRequestMethod(snapshot, params.method, params.languageId)
    ) {
      if (state === 'indexing') {
        pendingServerIds.push(serverId)
      } else {
        sawSyncedUnsupportedMethod = true
      }
      continue
    }
    readySessions.push({
      sessionKey,
      serverId,
      serviceGeneration: snapshot.serviceGeneration ?? tracked.serviceGeneration,
      state: state === 'ready' ? 'ready' : 'indexing',
      confirmedVersion: boundVersion,
      ...(tracked.documentStamp ? { documentStamp: tracked.documentStamp } : {}),
      precision: tracked.precision,
      session: snapshot
    })
  }
  if (readySessions.length > 0) {
    return {
      status: 'ready',
      leaseGeneration: boundGen,
      version: boundVersion,
      fence,
      readySessions,
      pendingServerIds
    }
  }
  if (!entry.hasAuthoritativeReceipt) {
    return null
  }
  if (entry.terminalUnavailableReason && pendingServerIds.length === 0) {
    return { status: 'unavailable', reason: entry.terminalUnavailableReason }
  }
  if (matchedCandidateCount === 0) {
    return { status: 'unavailable', reason: 'no_matching_sessions' }
  }
  if (pendingServerIds.length === 0) {
    if (sawSyncedUnsupportedMethod) {
      return { status: 'unavailable', reason: 'method_unsupported' }
    }
    if (sawErrorOrStopped) {
      return { status: 'unavailable', reason: 'session_error' }
    }
    if (entry.precision === 'legacy-batch') {
      return { status: 'unavailable', reason: 'sync_unconfirmed' }
    }
  }
  if (
    entry.awaitSettledEpoch === entry.progressEpoch &&
    (Date.now() >= entry.awaitDeadlineAt || entry.terminalUnavailableReason !== null)
  ) {
    return {
      status: 'unavailable',
      reason: entry.terminalUnavailableReason ?? 'sync_unconfirmed'
    }
  }
  return null
}

export function dispatchPublicDocSyncEvent(
  listeners: ReadonlySet<{
    hostKey: string | null
    listener: (event: LspDocumentSyncChangeEvent) => void
  }>,
  waiterWakers: ReadonlySet<() => void>,
  event: LspDocumentSyncChangeEvent & { hostKey: string }
): void {
  const { hostKey, ...publicEvent } = event
  for (const entry of Array.from(listeners)) {
    if (entry.hostKey === null || entry.hostKey === hostKey) {
      entry.listener(publicEvent)
    }
  }
  Array.from(waiterWakers).forEach((wake) => wake())
}
