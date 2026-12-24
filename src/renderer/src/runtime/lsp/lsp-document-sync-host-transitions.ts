import type { LspSyncDocumentResult } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  captureHostIdentityFence,
  isHostIdentityContinued,
  type HostIdentityFence
} from '../rpc/environment-revisions/host-identity-fence'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import { hasPendingDocumentSyncServers } from './lsp-document-sync-background-await'
import { applyHostRecoveryUnconfirmedTransition } from './lsp-document-ready-waiter'
import type { MutableTrackedDocSyncEntry } from './lsp-document-sync-mutations'
import {
  inferServerIdFromSessionKey,
  type LspAwaitDocumentReadyUnavailableReason,
  type LspDocumentSyncChangeEvent,
  type LspDocumentSyncChangeReason
} from './lsp-document-sync-types'
import {
  makeTrackedLspDocumentKey,
  type LspOpenDocumentRegistry
} from './lsp-open-document-registry'
import type { LspSessionStateStore } from './lsp-session-state-store'
import { peekRouteSupportsPersistentControlLeases } from './lsp-stale-save-capability'

export { applyHostRecoveryUnconfirmedTransition }

const DEFAULT_AWAIT_READY_TIMEOUT_MS = 15_000

export function recordTrackedDocumentSyncResult(deps: {
  route: HostRoute
  documentUri: string
  leaseGeneration: number
  sentVersion: number
  result: LspSyncDocumentResult
  entries: Map<string, MutableTrackedDocSyncEntry>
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
  applyReceipts: (
    entry: MutableTrackedDocSyncEntry,
    receipts: NonNullable<LspSyncDocumentResult['sessionReceipts']>,
    terminalReason: LspAwaitDocumentReadyUnavailableReason | null,
    sentVersion?: number
  ) => void
  ensureBackgroundAwait: (entry: MutableTrackedDocSyncEntry) => void
  emit: (
    entry: MutableTrackedDocSyncEntry,
    reason: LspDocumentSyncChangeReason,
    changedServerIds: readonly string[]
  ) => void
  wakeWaiters: () => void
}): void {
  const activeGen = deps.openDocuments.getOpenGeneration(deps.route, deps.documentUri)
  const doc = deps.openDocuments.getDocument(deps.route, deps.documentUri)
  if (!doc || activeGen !== deps.leaseGeneration) {
    return
  }
  const docKey = makeTrackedLspDocumentKey(deps.route, deps.documentUri)
  let entry = deps.entries.get(docKey)
  if (!entry || entry.leaseGeneration !== deps.leaseGeneration) {
    deps.noteDocumentRegistered({
      route: deps.route,
      documentUri: deps.documentUri,
      leaseGeneration: deps.leaseGeneration,
      version: doc.version,
      fence: captureHostIdentityFence(deps.route),
      isOpen: true
    })
    entry = deps.entries.get(docKey)
  }
  if (!entry || !isHostIdentityContinued(entry.fence)) {
    return
  }
  if (peekRouteSupportsPersistentControlLeases(deps.route) === false) {
    entry.hasAuthoritativeReceipt = true
    entry.terminalUnavailableReason = 'sync_unconfirmed'
    entry.awaitSettledEpoch = entry.progressEpoch
    deps.wakeWaiters()
    return
  }
  if (deps.result.sessionReceipts) {
    deps.applyReceipts(entry, deps.result.sessionReceipts, null, deps.sentVersion)
    if (entry.targetVersion === deps.sentVersion && hasPendingDocumentSyncServers(entry)) {
      deps.ensureBackgroundAwait(entry)
    }
    return
  }
  if (entry.targetVersion !== deps.sentVersion) {
    return
  }
  if (entry.receivedExactServerReceipt) {
    entry.hasAuthoritativeReceipt = true
    entry.terminalUnavailableReason = 'sync_unconfirmed'
    entry.awaitSettledEpoch = entry.progressEpoch
    deps.wakeWaiters()
    return
  }
  applyLegacyBatchSyncResult({
    entry,
    syncedSessions: deps.result.syncedSessions,
    sessionStore: deps.sessionStore,
    emit: deps.emit,
    wakeWaiters: deps.wakeWaiters
  })
}

export function applyLegacyBatchSyncResult(params: {
  entry: MutableTrackedDocSyncEntry
  syncedSessions: readonly string[]
  sessionStore: LspSessionStateStore
  emit: (
    entry: MutableTrackedDocSyncEntry,
    reason: LspDocumentSyncChangeReason,
    changedServerIds: readonly string[]
  ) => void
  wakeWaiters: () => void
}): void {
  const { entry, syncedSessions, sessionStore, emit, wakeWaiters } = params
  entry.precision = 'legacy-batch'
  entry.hasAuthoritativeReceipt = true
  const newlySynced: string[] = []
  for (const sessionKey of syncedSessions) {
    const snap = sessionStore.getSession(entry.hostKey, sessionKey)
    const serverId = snap?.serverId ?? inferServerIdFromSessionKey(sessionKey)
    const prev = entry.servers.get(sessionKey)
    const wasSynced = prev?.synced === true && prev.confirmedVersion === entry.targetVersion
    if (!entry.servers.has(sessionKey)) {
      entry.serverOrder.push(sessionKey)
    }
    entry.servers.set(sessionKey, {
      sessionKey,
      serverId,
      serviceGeneration: snap?.serviceGeneration ?? prev?.serviceGeneration ?? 0,
      ...(snap?.restartCount !== undefined ? { restartCount: snap.restartCount } : {}),
      state: snap?.state ?? 'ready',
      synced: true,
      confirmedVersion: entry.targetVersion,
      precision: 'legacy-batch'
    })
    if (!wasSynced) {
      newlySynced.push(serverId)
    }
  }
  if (syncedSessions.length === 0) {
    entry.terminalUnavailableReason = 'sync_unconfirmed'
  }
  entry.progressEpoch += 1
  entry.awaitSettledEpoch = entry.progressEpoch
  if (newlySynced.length > 0) {
    emit(entry, 'server-synced', newlySynced)
  } else {
    wakeWaiters()
  }
}

export function applyHostRecoveringTransition(params: {
  route: HostRoute
  hostKey: string
  recoveringHosts: Set<string>
  entries: Iterable<MutableTrackedDocSyncEntry>
  emit: (
    entry: MutableTrackedDocSyncEntry,
    reason: LspDocumentSyncChangeReason,
    changedServerIds: readonly string[]
  ) => void
  emitRaw: (event: LspDocumentSyncChangeEvent & { hostKey: string }) => void
  wakeWaiters: () => void
}): void {
  const { route, hostKey, recoveringHosts, entries, emit, emitRaw, wakeWaiters } = params
  const alreadyRecovering = recoveringHosts.has(hostKey)
  recoveringHosts.add(hostKey)
  let emittedForDoc = false
  for (const entry of entries) {
    if (entry.hostKey !== hostKey) {
      continue
    }
    emittedForDoc = true
    entry.waitAbort?.abort()
    entry.waitAbort = null
    entry.hasAuthoritativeReceipt = false
    entry.terminalUnavailableReason = null
    entry.awaitSettledEpoch = null
    const changed: string[] = []
    for (const server of entry.servers.values()) {
      server.documentStamp = undefined
      if (server.synced) {
        server.synced = false
        server.confirmedVersion = undefined
        changed.push(server.serverId)
      }
    }
    if (!alreadyRecovering || changed.length > 0) {
      emit(entry, 'host-recovering', changed)
    }
  }
  if (!alreadyRecovering && !emittedForDoc) {
    emitRaw({
      route,
      hostKey,
      documentUri: '',
      leaseGeneration: undefined,
      version: undefined,
      reason: 'host-recovering',
      changedServerIds: [],
      snapshot: null
    })
  }
  wakeWaiters()
}

export function applyHostReconnectedTransition(params: {
  hostKey: string
  recoveringHosts: Set<string>
  entries: Iterable<MutableTrackedDocSyncEntry>
  emit: (
    entry: MutableTrackedDocSyncEntry,
    reason: LspDocumentSyncChangeReason,
    changedServerIds: readonly string[]
  ) => void
  ensureBackgroundAwait: (entry: MutableTrackedDocSyncEntry) => void
  wakeWaiters: () => void
}): void {
  params.recoveringHosts.delete(params.hostKey)
  for (const entry of params.entries) {
    if (entry.hostKey === params.hostKey) {
      entry.fence = captureHostIdentityFence(entry.route)
      entry.progressEpoch += 1
      entry.awaitAttemptsForVersion = 0
      entry.awaitSettledEpoch = null
      entry.awaitDeadlineAt = Date.now() + DEFAULT_AWAIT_READY_TIMEOUT_MS
      params.emit(entry, 'host-reconnected', [])
      if (!entry.hasAuthoritativeReceipt || hasPendingDocumentSyncServers(entry)) {
        params.ensureBackgroundAwait(entry)
      }
    }
  }
  params.wakeWaiters()
}

export function applyHostInvalidatedTransition(params: {
  hostKey: string
  fallbackRoute?: HostRoute
  recoveringHosts: Set<string>
  entries: Map<string, MutableTrackedDocSyncEntry>
  emitRaw: (event: LspDocumentSyncChangeEvent & { hostKey: string }) => void
  wakeWaiters: () => void
}): void {
  params.recoveringHosts.delete(params.hostKey)
  const removed: MutableTrackedDocSyncEntry[] = []
  for (const [docKey, entry] of Array.from(params.entries.entries())) {
    if (entry.hostKey === params.hostKey) {
      entry.waitAbort?.abort()
      params.entries.delete(docKey)
      removed.push(entry)
    }
  }
  for (const entry of removed) {
    params.emitRaw({
      route: entry.route,
      hostKey: params.hostKey,
      documentUri: entry.documentUri,
      leaseGeneration: entry.leaseGeneration,
      version: entry.targetVersion,
      reason: 'host-invalidated',
      changedServerIds: Array.from(entry.servers.values(), (s) => s.serverId),
      snapshot: null
    })
  }
  if (removed.length === 0 && params.fallbackRoute) {
    params.emitRaw({
      route: params.fallbackRoute,
      hostKey: params.hostKey,
      documentUri: '',
      leaseGeneration: undefined,
      version: undefined,
      reason: 'host-invalidated',
      changedServerIds: [],
      snapshot: null
    })
  }
  params.wakeWaiters()
}
