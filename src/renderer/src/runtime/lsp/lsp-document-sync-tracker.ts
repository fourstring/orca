import type {
  LspServerPushEvent,
  LspSyncDocumentResult
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { HostIdentityFence } from '../rpc/environment-revisions/host-identity-fence'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import { dispatchPublicDocSyncEvent } from './lsp-document-ready-evaluator'
import { markTrackedDocSyncUnconfirmed, runAwaitDocumentReady } from './lsp-document-ready-waiter'
import {
  entryHasAuthoritativeSyncAtVersion,
  entryHasCoveredServerReceiptAtVersion,
  startBackgroundDocumentSyncAwait
} from './lsp-document-sync-background-await'
import {
  applyHostInvalidatedTransition,
  applyHostReconnectedTransition,
  applyHostRecoveringTransition,
  applyHostRecoveryUnconfirmedTransition,
  recordTrackedDocumentSyncResult
} from './lsp-document-sync-host-transitions'
import {
  applyReceiptsToTrackedEntry,
  applySessionStatusToTrackedEntries,
  buildRegisteredDocSyncEntry,
  emitTrackedDocEntryEvent,
  type MutableTrackedDocSyncEntry
} from './lsp-document-sync-mutations'
import {
  buildTrackedDocSnapshot,
  closeTrackedDocEntry,
  dispatchTrackedPushEvent,
  invalidateMatchingTrackedServerStamps
} from './lsp-document-sync-stamps'
import type {
  LspAwaitDocumentReadyParams,
  LspAwaitDocumentReadyResult,
  LspDocumentSyncChangeEvent,
  LspDocumentSyncChangeReason,
  LspDocumentSyncSnapshot,
  LspDocumentSyncTrackerDeps,
  RequestStampPlan,
  SentServerStampExpectation
} from './lsp-document-sync-types'
import { hostRouteKey, makeTrackedLspDocumentKey } from './lsp-open-document-registry'
import { buildEntryRequestStampPlan } from './lsp-targeted-client-request'

export type * from './lsp-document-sync-types'

export class LspDocumentSyncTracker {
  private readonly entries = new Map<string, MutableTrackedDocSyncEntry>()
  private readonly recoveringHosts = new Set<string>()
  private readonly listeners = new Set<{
    hostKey: string | null
    listener: (event: LspDocumentSyncChangeEvent) => void
  }>()
  private readonly waiterWakers = new Set<() => void>()
  private disposed = false

  constructor(private readonly deps: LspDocumentSyncTrackerDeps) {}

  onDocumentSyncChange(
    listener: (event: LspDocumentSyncChangeEvent) => void,
    route?: HostRoute
  ): () => void {
    const entry = { hostKey: route ? hostRouteKey(route) : null, listener }
    this.listeners.add(entry)
    return () => void this.listeners.delete(entry)
  }

  getSnapshot(route: HostRoute, documentUri: string): LspDocumentSyncSnapshot | null {
    const entry = this.entries.get(makeTrackedLspDocumentKey(route, documentUri))
    return entry
      ? buildTrackedDocSnapshot(
          entry,
          this.deps.openDocuments.getDocument(route, documentUri)?.dirty ?? false,
          this.recoveringHosts.has(entry.hostKey)
        )
      : null
  }

  noteDocumentRegistered(params: {
    route: HostRoute
    documentUri: string
    leaseGeneration: number
    version: number
    fence: HostIdentityFence
    isOpen: boolean
  }): void {
    if (this.disposed) {
      return
    }
    const nextEntry = buildRegisteredDocSyncEntry({
      ...params,
      existing: this.entries.get(makeTrackedLspDocumentKey(params.route, params.documentUri)),
      peekPerServerDocumentSync: this.deps.peekPerServerDocumentSync
    })
    this.entries.set(nextEntry.docKey, nextEntry)
    this.hostTransitionCtx(nextEntry.hostKey).emit(
      nextEntry,
      params.isOpen ? 'lease-opened' : 'version-changed',
      []
    )
  }

  noteDocumentClosed(route: HostRoute, documentUri: string, expectedGen?: number): void {
    closeTrackedDocEntry({
      entries: this.entries,
      route,
      documentUri,
      expectedGen,
      emitRaw: (ev) => dispatchPublicDocSyncEvent(this.listeners, this.waiterWakers, ev)
    })
  }

  recordSyncResult(params: {
    route: HostRoute
    documentUri: string
    leaseGeneration: number
    sentVersion: number
    result: LspSyncDocumentResult
  }): void {
    if (!this.disposed) {
      recordTrackedDocumentSyncResult({
        ...params,
        ...this.hostTransitionCtx(''),
        entries: this.entries,
        openDocuments: this.deps.openDocuments,
        sessionStore: this.deps.sessionStore,
        noteDocumentRegistered: (reg) => this.noteDocumentRegistered(reg),
        applyReceipts: (entry, receipts, terminalReason, sentVersion) =>
          applyReceiptsToTrackedEntry({
            entry,
            receipts,
            terminalReason,
            sentVersion,
            sessionStore: this.deps.sessionStore,
            ...this.hostTransitionCtx(entry.hostKey)
          })
      })
    }
  }

  getRequestStampPlan(route: HostRoute, documentUri: string, serverId?: string): RequestStampPlan {
    return buildEntryRequestStampPlan(
      this.entries.get(makeTrackedLspDocumentKey(route, documentUri)),
      serverId
    )
  }

  invalidateMatchingServerStamps(
    route: HostRoute,
    documentUri: string,
    expectations: readonly SentServerStampExpectation[]
  ): void {
    const entry = this.entries.get(makeTrackedLspDocumentKey(route, documentUri))
    if (!this.disposed && entry) {
      invalidateMatchingTrackedServerStamps({
        entry,
        documentUri,
        expectations,
        ...this.hostTransitionCtx(entry.hostKey)
      })
    }
  }

  isHostRecovering(hostKey: string): boolean {
    return this.recoveringHosts.has(hostKey)
  }

  hasAuthoritativeSyncAtVersion(
    route: HostRoute,
    documentUri: string,
    leaseGeneration: number,
    version: number
  ): boolean {
    return entryHasAuthoritativeSyncAtVersion(
      this.entries.get(makeTrackedLspDocumentKey(route, documentUri)),
      this.recoveringHosts,
      leaseGeneration,
      version
    )
  }

  hasCoveredServerReceiptAtVersion(
    route: HostRoute,
    documentUri: string,
    leaseGeneration: number,
    version: number
  ): boolean {
    return entryHasCoveredServerReceiptAtVersion(
      this.entries.get(makeTrackedLspDocumentKey(route, documentUri)),
      leaseGeneration,
      version
    )
  }

  markDocumentSyncUnconfirmed(r: HostRoute, uri: string, gen: number, ver: number): void {
    const entry = this.entries.get(makeTrackedLspDocumentKey(r, uri))
    if (!this.disposed && entry) {
      const { emit } = this.hostTransitionCtx(entry.hostKey)
      markTrackedDocSyncUnconfirmed({ entry, leaseGeneration: gen, expectedVersion: ver, emit })
    }
  }

  markHostRecovering(route: HostRoute, hostKey: string): void {
    applyHostRecoveringTransition({ route, ...this.hostTransitionCtx(hostKey) })
  }

  markHostReconnected(_route: HostRoute, hostKey: string): void {
    applyHostReconnectedTransition(this.hostTransitionCtx(hostKey))
  }

  settlePartialOrFailedHostRecovery(
    hostKey: string,
    failedDocKeys?: ReadonlySet<string>,
    deferredDocKeys?: ReadonlySet<string>
  ): void {
    const ctx = this.hostTransitionCtx(hostKey)
    applyHostRecoveryUnconfirmedTransition({ ...ctx, failedDocKeys, deferredDocKeys })
  }

  markHostInvalidated(hostKey: string, fallbackRoute?: HostRoute): void {
    applyHostInvalidatedTransition({
      ...this.hostTransitionCtx(hostKey),
      fallbackRoute,
      entries: this.entries
    })
  }

  handlePushEvent(_route: HostRoute, hostKey: string, event: LspServerPushEvent): void {
    if (!this.disposed) {
      const ctx = this.hostTransitionCtx(hostKey)
      dispatchTrackedPushEvent({
        ...ctx,
        event,
        openDocuments: this.deps.openDocuments,
        applySessionStatus: (session) =>
          applySessionStatusToTrackedEntries({
            ...ctx,
            session,
            openDocuments: this.deps.openDocuments
          })
      })
    }
  }

  awaitDocumentReady(params: LspAwaitDocumentReadyParams): Promise<LspAwaitDocumentReadyResult> {
    return runAwaitDocumentReady({
      params,
      isDisposed: () => this.disposed,
      entries: this.entries,
      recoveringHosts: this.recoveringHosts,
      waiterWakers: this.waiterWakers,
      openDocuments: this.deps.openDocuments,
      sessionStore: this.deps.sessionStore,
      noteDocumentRegistered: (reg) => this.noteDocumentRegistered(reg),
      ensureBackgroundAwait: (e) => this.ensureBackgroundAwait(e)
    })
  }

  dispose(): void {
    if (!this.disposed) {
      this.disposed = true
      this.entries.forEach((entry) => entry.waitAbort?.abort())
      this.entries.clear()
      this.recoveringHosts.clear()
      this.listeners.clear()
      Array.from(this.waiterWakers).forEach((wake) => wake())
    }
  }

  private ensureBackgroundAwait(entry: MutableTrackedDocSyncEntry): void {
    startBackgroundDocumentSyncAwait({
      entry,
      isEntryActive: () => !this.disposed && this.entries.get(entry.docKey) === entry,
      isHostRecovering: () => this.recoveringHosts.has(entry.hostKey),
      hasWaiters: () => this.waiterWakers.size > 0,
      openDocuments: this.deps.openDocuments,
      resolvePerServerDocumentSyncOutcome: this.deps.resolvePerServerDocumentSyncOutcome,
      callAwaitDocumentSync: this.deps.callAwaitDocumentSync,
      applyReceipts: (receipts, terminalReason) =>
        applyReceiptsToTrackedEntry({
          entry,
          receipts,
          terminalReason,
          sessionStore: this.deps.sessionStore,
          ...this.hostTransitionCtx(entry.hostKey)
        }),
      wakeWaiters: () => Array.from(this.waiterWakers).forEach((wake) => wake())
    })
  }

  private hostTransitionCtx(hostKey: string) {
    return {
      hostKey,
      recoveringHosts: this.recoveringHosts,
      entries: this.entries.values(),
      emit: (
        e: MutableTrackedDocSyncEntry,
        r: LspDocumentSyncChangeReason,
        ids: readonly string[]
      ) =>
        emitTrackedDocEntryEvent({
          entry: e,
          reason: r,
          changedServerIds: ids,
          openDocuments: this.deps.openDocuments,
          recoveringHosts: this.recoveringHosts,
          emitRaw: (ev) => dispatchPublicDocSyncEvent(this.listeners, this.waiterWakers, ev)
        }),
      emitRaw: (ev: LspDocumentSyncChangeEvent & { hostKey: string }) =>
        dispatchPublicDocSyncEvent(this.listeners, this.waiterWakers, ev),
      ensureBackgroundAwait: (e: MutableTrackedDocSyncEntry) => this.ensureBackgroundAwait(e),
      wakeWaiters: () => Array.from(this.waiterWakers).forEach((wake) => wake())
    }
  }
}
