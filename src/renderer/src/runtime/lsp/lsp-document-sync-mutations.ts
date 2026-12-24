import type {
  LspServerDocumentSyncReceipt,
  LspSessionStatusSnapshot
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type {
  LspAwaitDocumentReadyUnavailableReason,
  LspDocumentSyncChangeEvent,
  LspDocumentSyncChangeReason
} from './lsp-document-sync-types'
import {
  buildRegisteredDocSyncEntry,
  type MutableTrackedDocSyncEntry
} from './lsp-document-ready-evaluator'
import type { LspOpenDocumentRegistry } from './lsp-open-document-registry'
import {
  buildTrackedDocSnapshot,
  bumpEntryAwaitProgress,
  filterFreshSessionReceipts,
  matchesTrackedEntryScope
} from './lsp-document-sync-stamps'
import type { LspSessionStateStore } from './lsp-session-state-store'

export { buildRegisteredDocSyncEntry, type MutableTrackedDocSyncEntry }

export function applyReceiptsToTrackedEntry(params: {
  entry: MutableTrackedDocSyncEntry
  receipts: readonly LspServerDocumentSyncReceipt[]
  terminalReason: LspAwaitDocumentReadyUnavailableReason | null
  sentVersion?: number
  sessionStore: LspSessionStateStore
  emit: (
    entry: MutableTrackedDocSyncEntry,
    reason: LspDocumentSyncChangeReason,
    changedServerIds: readonly string[]
  ) => void
  wakeWaiters: () => void
}): void {
  const { entry, receipts, terminalReason, sentVersion, sessionStore, emit, wakeWaiters } = params
  const { freshReceipts, preservedNewerKeys } = filterFreshSessionReceipts(
    entry,
    receipts,
    sessionStore
  )
  if (sentVersion !== undefined && sentVersion !== entry.targetVersion) {
    return
  }
  const wasUnauthoritative = !entry.hasAuthoritativeReceipt
  entry.precision = 'exact-content'
  entry.hasAuthoritativeReceipt = true
  entry.receivedExactServerReceipt = true
  const newlySynced: string[] = []
  const restamped: string[] = []
  const invalidated: string[] = []
  const seenKeys = new Set<string>(preservedNewerKeys)
  const nextOrder: string[] = []
  for (const receipt of freshReceipts) {
    seenKeys.add(receipt.sessionKey)
    nextOrder.push(receipt.sessionKey)
    const prev = entry.servers.get(receipt.sessionKey)
    const versionMatches = receipt.synced && receipt.confirmedClientVersion === entry.targetVersion
    const wasSynced = prev?.synced === true && prev.confirmedVersion === entry.targetVersion
    const stampChanged =
      versionMatches &&
      wasSynced &&
      receipt.documentStamp !== undefined &&
      prev?.documentStamp !== receipt.documentStamp
    entry.servers.set(receipt.sessionKey, {
      sessionKey: receipt.sessionKey,
      serverId: receipt.serverId,
      serviceGeneration: receipt.serviceGeneration,
      ...(receipt.session?.restartCount !== undefined
        ? { restartCount: receipt.session.restartCount }
        : {}),
      state: receipt.state,
      synced: versionMatches,
      ...(versionMatches ? { confirmedVersion: entry.targetVersion } : {}),
      ...(versionMatches && receipt.documentStamp ? { documentStamp: receipt.documentStamp } : {}),
      precision: 'exact-content'
    })
    if (versionMatches && !wasSynced) {
      newlySynced.push(receipt.serverId)
    } else if (stampChanged) {
      restamped.push(receipt.serverId)
    } else if (!versionMatches && wasSynced) {
      invalidated.push(receipt.serverId)
    }
  }
  for (const preservedKey of preservedNewerKeys) {
    nextOrder.push(preservedKey)
  }
  for (const [oldKey, oldServer] of Array.from(entry.servers.entries())) {
    if (!seenKeys.has(oldKey)) {
      entry.servers.delete(oldKey)
      if (oldServer.synced) {
        invalidated.push(oldServer.serverId)
      }
    }
  }
  entry.serverOrder = nextOrder
  entry.terminalUnavailableReason =
    entry.servers.size === 0 ? (terminalReason ?? 'no_matching_sessions') : terminalReason
  if (
    wasUnauthoritative ||
    newlySynced.length > 0 ||
    restamped.length > 0 ||
    invalidated.length > 0
  ) {
    entry.progressEpoch += 1
    entry.awaitSettledEpoch = null
  }
  if (invalidated.length > 0) {
    emit(entry, 'server-invalidated', invalidated)
  }
  const syncedOrRestamped = [...newlySynced, ...restamped]
  if (syncedOrRestamped.length > 0) {
    emit(entry, 'server-synced', syncedOrRestamped)
  } else if (invalidated.length === 0) {
    wakeWaiters()
  }
}

export function applySessionStatusToTrackedEntries(params: {
  entries: Iterable<MutableTrackedDocSyncEntry>
  hostKey: string
  session: LspSessionStatusSnapshot
  openDocuments: LspOpenDocumentRegistry
  emit: (
    entry: MutableTrackedDocSyncEntry,
    reason: LspDocumentSyncChangeReason,
    changedServerIds: readonly string[]
  ) => void
  ensureBackgroundAwait: (entry: MutableTrackedDocSyncEntry) => void
}): void {
  const { entries, hostKey, session, openDocuments, emit, ensureBackgroundAwait } = params
  for (const entry of entries) {
    if (
      entry.hostKey !== hostKey ||
      !matchesTrackedEntryScope(entry, hostKey, session, openDocuments)
    ) {
      continue
    }
    const prev = entry.servers.get(session.sessionKey)
    const incomingGen = session.serviceGeneration ?? prev?.serviceGeneration ?? 0
    const generationChanged = Boolean(
      prev &&
      ((session.serviceGeneration !== undefined &&
        prev.serviceGeneration > 0 &&
        session.serviceGeneration !== prev.serviceGeneration) ||
        (prev.precision === 'legacy-batch' &&
          session.restartCount !== undefined &&
          prev.restartCount !== undefined &&
          session.restartCount !== prev.restartCount))
    )
    if (
      session.state === 'stopped' ||
      session.state === 'error' ||
      session.state === 'degraded' ||
      session.state === 'starting'
    ) {
      const previousState = prev?.state
      const isNewServer = !prev
      if (prev) {
        const wasSynced = prev.synced
        prev.state = session.state
        if (session.serviceGeneration !== undefined) {
          prev.serviceGeneration = session.serviceGeneration
        }
        if (session.restartCount !== undefined) {
          prev.restartCount = session.restartCount
        }
        prev.synced = false
        prev.confirmedVersion = undefined
        prev.documentStamp = undefined
        if (session.state === 'stopped') {
          entry.servers.delete(session.sessionKey)
          entry.serverOrder = entry.serverOrder.filter((key) => key !== session.sessionKey)
        }
        if (wasSynced) {
          entry.progressEpoch += 1
          emit(entry, 'server-invalidated', [session.serverId])
        }
      } else if (session.state === 'starting' || session.state === 'degraded') {
        entry.serverOrder.push(session.sessionKey)
        entry.servers.set(session.sessionKey, {
          sessionKey: session.sessionKey,
          serverId: session.serverId,
          serviceGeneration: incomingGen,
          ...(session.restartCount !== undefined ? { restartCount: session.restartCount } : {}),
          state: session.state,
          synced: false,
          precision: entry.precision
        })
      }
      if (session.state === 'starting' || session.state === 'degraded') {
        entry.terminalUnavailableReason = null
        if (isNewServer || generationChanged) {
          bumpEntryAwaitProgress(entry, true)
        } else if (previousState !== session.state) {
          bumpEntryAwaitProgress(entry, false)
        }
        ensureBackgroundAwait(entry)
      }
      continue
    }
    if (!prev) {
      entry.serverOrder.push(session.sessionKey)
      entry.servers.set(session.sessionKey, {
        sessionKey: session.sessionKey,
        serverId: session.serverId,
        serviceGeneration: incomingGen,
        liveBudgetResetGen: incomingGen,
        ...(session.restartCount !== undefined ? { restartCount: session.restartCount } : {}),
        state: session.state,
        synced: false,
        precision: entry.precision
      })
      entry.terminalUnavailableReason = null
      bumpEntryAwaitProgress(entry, true)
      ensureBackgroundAwait(entry)
      continue
    }
    const previousState = prev.state
    prev.state = session.state
    if (session.restartCount !== undefined) {
      prev.restartCount = session.restartCount
    }
    if (generationChanged) {
      const wasSynced = prev.synced
      if (session.serviceGeneration !== undefined) {
        prev.serviceGeneration = session.serviceGeneration
      }
      prev.liveBudgetResetGen = prev.serviceGeneration
      prev.synced = false
      prev.confirmedVersion = undefined
      prev.documentStamp = undefined
      entry.terminalUnavailableReason = null
      bumpEntryAwaitProgress(entry, true)
      if (wasSynced) {
        emit(entry, 'server-invalidated', [session.serverId])
      }
      ensureBackgroundAwait(entry)
    } else if (prev.synced && previousState === 'indexing' && session.state === 'ready') {
      entry.progressEpoch += 1
      emit(entry, 'session-ready', [session.serverId])
    } else if (!prev.synced) {
      const effectiveGen = prev.serviceGeneration
      const firstLiveTransitionInGen =
        previousState !== 'indexing' &&
        previousState !== 'ready' &&
        prev.liveBudgetResetGen !== effectiveGen
      if (firstLiveTransitionInGen) {
        prev.liveBudgetResetGen = effectiveGen
        bumpEntryAwaitProgress(entry, true)
      } else if (previousState !== session.state) {
        bumpEntryAwaitProgress(entry, false)
      }
      ensureBackgroundAwait(entry)
    }
  }
}

export function emitTrackedDocEntryEvent(params: {
  entry: MutableTrackedDocSyncEntry
  reason: LspDocumentSyncChangeReason
  changedServerIds: readonly string[]
  openDocuments: LspOpenDocumentRegistry
  recoveringHosts: ReadonlySet<string>
  emitRaw: (event: LspDocumentSyncChangeEvent & { hostKey: string }) => void
}): void {
  const { entry } = params
  const doc = params.openDocuments.getDocument(entry.route, entry.documentUri)
  params.emitRaw({
    route: entry.route,
    hostKey: entry.hostKey,
    documentUri: entry.documentUri,
    leaseGeneration: entry.leaseGeneration,
    version: entry.targetVersion,
    reason: params.reason,
    changedServerIds: params.changedServerIds,
    snapshot: buildTrackedDocSnapshot(
      entry,
      doc?.dirty ?? false,
      params.recoveringHosts.has(entry.hostKey)
    )
  })
}
