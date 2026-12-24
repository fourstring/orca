import { compareSameGenerationLspDocumentStamps } from '../../../../shared/lsp/lsp-document-stamp'
import { normalizeLspUriForMatch } from '../../../../shared/lsp/uri-mapping/lsp-document-uri-codec'
import type {
  LspServerDocumentSyncReceipt,
  LspServerPushEvent,
  LspSessionStatusSnapshot
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import type { MutableTrackedDocSyncEntry } from './lsp-document-sync-mutations'
import type {
  LspDocumentServerSyncState,
  LspDocumentSyncChangeEvent,
  LspDocumentSyncChangeReason,
  LspDocumentSyncSnapshot,
  SentServerStampExpectation
} from './lsp-document-sync-types'
import {
  makeTrackedLspDocumentKey,
  type LspOpenDocumentRegistry
} from './lsp-open-document-registry'
import { matchesLspSessionScope } from './lsp-session-scope-matcher'
import type { LspSessionStateStore } from './lsp-session-state-store'

const DEFAULT_AWAIT_READY_TIMEOUT_MS = 15_000

export function bumpEntryAwaitProgress(
  entry: MutableTrackedDocSyncEntry,
  resetBudget = false
): void {
  entry.progressEpoch += 1
  entry.awaitSettledEpoch = null
  if (resetBudget) {
    entry.awaitAttemptsForVersion = 0
  }
  entry.awaitDeadlineAt = Math.max(
    entry.awaitDeadlineAt,
    Date.now() + DEFAULT_AWAIT_READY_TIMEOUT_MS
  )
}

export function filterFreshSessionReceipts(
  entry: MutableTrackedDocSyncEntry,
  receipts: readonly LspServerDocumentSyncReceipt[],
  sessionStore: LspSessionStateStore
): { freshReceipts: LspServerDocumentSyncReceipt[]; preservedNewerKeys: Set<string> } {
  const freshReceipts: LspServerDocumentSyncReceipt[] = []
  const preservedNewerKeys = new Set<string>()
  const snapshots: LspSessionStatusSnapshot[] = []
  for (const receipt of receipts) {
    const prev = entry.servers.get(receipt.sessionKey)
    const storeSnap = sessionStore.getSession(entry.hostKey, receipt.sessionKey)
    const knownGen = Math.max(prev?.serviceGeneration ?? 0, storeSnap?.serviceGeneration ?? 0)
    if (knownGen > 0 && receipt.serviceGeneration > 0 && receipt.serviceGeneration < knownGen) {
      if (prev) {
        preservedNewerKeys.add(receipt.sessionKey)
      }
      continue
    }
    freshReceipts.push(receipt)
    if (receipt.session) {
      snapshots.push(receipt.session)
    }
  }
  if (snapshots.length > 0) {
    sessionStore.upsertSessions(entry.hostKey, snapshots)
  }
  return { freshReceipts, preservedNewerKeys }
}

export function closeTrackedDocEntry(params: {
  entries: Map<string, MutableTrackedDocSyncEntry>
  route: HostRoute
  documentUri: string
  expectedGen?: number
  emitRaw: (event: LspDocumentSyncChangeEvent & { hostKey: string }) => void
}): void {
  const docKey = makeTrackedLspDocumentKey(params.route, params.documentUri)
  const existing = params.entries.get(docKey)
  if (
    !existing ||
    (params.expectedGen !== undefined && existing.leaseGeneration !== params.expectedGen)
  ) {
    return
  }
  existing.waitAbort?.abort()
  params.entries.delete(docKey)
  params.emitRaw({
    route: params.route,
    hostKey: existing.hostKey,
    documentUri: params.documentUri,
    leaseGeneration: existing.leaseGeneration,
    version: existing.targetVersion,
    reason: 'lease-closed',
    changedServerIds: [],
    snapshot: null
  })
}

export function buildTrackedDocSnapshot(
  entry: MutableTrackedDocSyncEntry,
  dirty: boolean,
  hostRecovering: boolean
): LspDocumentSyncSnapshot {
  return {
    route: entry.route,
    documentUri: entry.documentUri,
    leaseGeneration: entry.leaseGeneration,
    targetVersion: entry.targetVersion,
    dirty,
    hostRecovering,
    fence: entry.fence,
    servers: entry.serverOrder
      .map((k) => entry.servers.get(k))
      .filter((s): s is LspDocumentServerSyncState => Boolean(s))
      .map((s) => ({ ...s }))
  }
}

export function invalidateMatchingTrackedServerStamps(params: {
  entry: MutableTrackedDocSyncEntry
  documentUri: string
  expectations: readonly SentServerStampExpectation[]
  emit: (
    entry: MutableTrackedDocSyncEntry,
    reason: LspDocumentSyncChangeReason,
    changedServerIds: readonly string[]
  ) => void
  ensureBackgroundAwait: (entry: MutableTrackedDocSyncEntry) => void
}): void {
  const { entry, documentUri, expectations, emit, ensureBackgroundAwait } = params
  if (
    expectations.length === 0 ||
    normalizeLspUriForMatch(entry.documentUri) !== normalizeLspUriForMatch(documentUri)
  ) {
    return
  }
  const invalidated: string[] = []
  for (const exp of expectations) {
    if (
      entry.leaseGeneration !== exp.leaseGeneration ||
      entry.targetVersion !== exp.targetVersion
    ) {
      continue
    }
    const candidates =
      exp.sessionKey !== undefined
        ? [entry.servers.get(exp.sessionKey)]
        : Array.from(entry.servers.values())
    for (const server of candidates) {
      if (
        server &&
        server.serverId === exp.serverId &&
        server.synced &&
        server.confirmedVersion === exp.targetVersion &&
        server.serviceGeneration === exp.serviceGeneration &&
        server.documentStamp === exp.documentStamp
      ) {
        server.synced = false
        server.confirmedVersion = undefined
        server.documentStamp = undefined
        invalidated.push(server.serverId)
      }
    }
  }
  if (invalidated.length > 0) {
    bumpEntryAwaitProgress(entry)
    emit(entry, 'server-invalidated', invalidated)
    ensureBackgroundAwait(entry)
  }
}

export function dispatchTrackedPushEvent(params: {
  entries: Iterable<MutableTrackedDocSyncEntry>
  hostKey: string
  event: LspServerPushEvent
  openDocuments: LspOpenDocumentRegistry
  applySessionStatus: (session: LspSessionStatusSnapshot) => void
  emit: (
    entry: MutableTrackedDocSyncEntry,
    reason: LspDocumentSyncChangeReason,
    changedServerIds: readonly string[]
  ) => void
  ensureBackgroundAwait: (entry: MutableTrackedDocSyncEntry) => void
  wakeWaiters: () => void
}): void {
  const { event, hostKey } = params
  if (event.type === 'sessionStatus') {
    params.applySessionStatus(event.session)
    params.wakeWaiters()
    return
  }
  if (event.type === 'capabilitiesChanged') {
    for (const entry of params.entries) {
      if (entry.hostKey === hostKey) {
        entry.progressEpoch += 1
        if (entry.servers.get(event.sessionKey)?.synced) {
          params.emit(entry, 'session-ready', [event.serverId])
        }
      }
    }
    params.wakeWaiters()
    return
  }
  if (event.type === 'diagnostics') {
    handleDiagnosticsStampProgress({
      entries: params.entries,
      hostKey,
      sessionKey: event.sessionKey,
      serverId: event.serverId,
      serviceGeneration: event.serviceGeneration,
      documentStamp: event.documentStamp,
      documentUri: event.documentUri,
      emit: params.emit,
      ensureBackgroundAwait: params.ensureBackgroundAwait
    })
  }
}

export function matchesTrackedEntryScope(
  entry: MutableTrackedDocSyncEntry,
  hostKey: string,
  session: LspSessionStatusSnapshot,
  openDocuments: LspOpenDocumentRegistry
): boolean {
  if (entry.servers.has(session.sessionKey)) {
    return true
  }
  const doc = openDocuments.getDocument(entry.route, entry.documentUri)
  return (
    doc !== undefined &&
    matchesLspSessionScope(hostKey, session, {
      route: entry.route,
      filePath: doc.filePath,
      languageId: doc.languageId,
      ...(doc.isShadowDocument ? { skipProjectRootContainment: true } : {})
    })
  )
}

export function handleDiagnosticsStampProgress(params: {
  entries: Iterable<MutableTrackedDocSyncEntry>
  hostKey: string
  sessionKey: string
  serverId: string
  serviceGeneration?: number
  documentStamp?: string
  documentUri: string
  emit: (
    entry: MutableTrackedDocSyncEntry,
    reason: LspDocumentSyncChangeReason,
    changedServerIds: readonly string[]
  ) => void
  ensureBackgroundAwait: (entry: MutableTrackedDocSyncEntry) => void
}): void {
  const normalizedUri = normalizeLspUriForMatch(params.documentUri)
  for (const entry of params.entries) {
    if (
      entry.hostKey !== params.hostKey ||
      normalizeLspUriForMatch(entry.documentUri) !== normalizedUri
    ) {
      continue
    }
    const server = entry.servers.get(params.sessionKey)
    if (
      server?.synced &&
      server.documentStamp &&
      params.documentStamp &&
      params.serviceGeneration !== undefined
    ) {
      const cmp = compareSameGenerationLspDocumentStamps(
        params.documentStamp,
        server.documentStamp,
        params.serviceGeneration
      )
      if (cmp !== null && cmp > 0) {
        invalidateMatchingTrackedServerStamps({
          entry,
          documentUri: entry.documentUri,
          expectations: [
            {
              sessionKey: server.sessionKey,
              serverId: server.serverId,
              serviceGeneration: server.serviceGeneration,
              documentStamp: server.documentStamp,
              leaseGeneration: entry.leaseGeneration,
              targetVersion: entry.targetVersion
            }
          ],
          emit: params.emit,
          ensureBackgroundAwait: params.ensureBackgroundAwait
        })
      }
      continue
    }
    if ((!server || !server.synced) && params.documentStamp) {
      if (entry.awaitSettledEpoch === entry.progressEpoch) {
        entry.progressEpoch += 1
        entry.awaitSettledEpoch = null
      }
      if (entry.awaitDeadlineAt <= Date.now()) {
        entry.awaitDeadlineAt = Date.now() + DEFAULT_AWAIT_READY_TIMEOUT_MS
      }
      params.ensureBackgroundAwait(entry)
    }
  }
}
