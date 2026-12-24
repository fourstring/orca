import type {
  LspSyncDocumentParams,
  LspTextDocumentContentChangeEvent
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  applyChangeWithClientLease,
  applyCloseWithClientLease,
  applyOpenWithClientLease,
  applySaveWithClientLease,
  DEFAULT_LSP_CLIENT_ID,
  evaluateClientLeaseContentSync,
  type CloseLeaseMutationResult,
  type LspClientDocumentLease,
  type SaveLeaseMutationResult,
  type SeededLspOpenDocument
} from './lsp-document-client-leases'
import {
  collectMatchingClientLeaseTargets,
  dispatchTrackedDocumentClose,
  dispatchTrackedDocumentSync,
  type LspDocumentCloseDispatchHooks
} from './lsp-document-sync-dispatch'
import {
  attributeDiagnosticsPushForDocument,
  type ClosedGenerationDocumentHistory,
  matchesDeliveredDocumentStamp,
  recordClosedDocumentGenerationHistory,
  recordDeliveredDocumentState
} from './lsp-document-stamp-ledger'

export class LspDocumentSyncQueue {
  private readonly tails = new Map<string, Promise<void>>()

  enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    const run = previous.then(task, task)
    const settledTail = run.then(
      () => undefined,
      () => undefined
    )
    this.tails.set(key, settledTail)
    const cleanup = (): void => {
      if (this.tails.get(key) === settledTail) {
        this.tails.delete(key)
      }
    }
    settledTail.then(cleanup, cleanup)
    return run
  }
}

export type TrackedOpenDocument = {
  documentUri: string
  filePath: string
  languageId: string
  version: number
  text: string
  isShadowDocument: boolean
  mutationSeq: number
  lastSentGeneration: number
  lastSentSeq: number
  lastSentText?: string
  lastSentStamp?: string
  lastDeliveredClientId?: string
  serverVersionOffsetInGen?: number
  maxWireVersionInGen?: number
  minValidWireVersionInGen?: number
  sentStampsByServerVersion?: Map<number, string>
  collidedServerVersions?: Set<number>
  hadAmbiguousResetOrSwitchInGen?: boolean
  hadTextMutationInGen?: boolean
  replayCoveredSeq: number
  activeClientId: string
  clientLeases: Map<string, LspClientDocumentLease>
}

export class LspSessionDocumentTracker {
  private readonly documents = new Map<string, TrackedOpenDocument>()
  private readonly closedHistoryByUri = new Map<string, ClosedGenerationDocumentHistory>()
  private readonly evictedClosedFloorByUri = new Map<
    string,
    { gen: number; maxServerVersion: number }
  >()
  private nextMutationSeq = 0

  private allocateSeq = (): number => ++this.nextMutationSeq

  get totalCount(): number {
    return this.documents.size
  }

  get realDocumentCount(): number {
    return this.getOpenDocuments().length
  }

  isShadow(documentUri: string): boolean {
    return Boolean(this.documents.get(documentUri)?.isShadowDocument)
  }

  hasOpenDocument(documentUri: string, includeShadow: boolean = true): boolean {
    const doc = this.documents.get(documentUri)
    return doc ? includeShadow || !doc.isShadowDocument : false
  }

  evaluateClientSync(
    documentUri: string,
    clientId: string | undefined,
    currentGeneration: number,
    isLive: boolean
  ): { synced: boolean; confirmedClientVersion?: number; documentStamp?: string } {
    return evaluateClientLeaseContentSync({
      doc: this.documents.get(documentUri),
      rawClientId: clientId,
      currentGeneration,
      isLive
    })
  }

  attributeDiagnosticsPush(
    documentUri: string,
    currentGeneration: number,
    lspVersion: number | undefined
  ): { serviceGeneration?: number; documentStamp?: string } {
    return attributeDiagnosticsPushForDocument(
      this.documents.get(documentUri),
      currentGeneration,
      lspVersion
    )
  }

  matchesExpectedStamp(params: {
    documentUri: string
    currentGeneration: number
    isLive: boolean
    expectedGeneration: number
    expectedStamp: string
  }): boolean {
    return matchesDeliveredDocumentStamp({
      doc: this.documents.get(params.documentUri),
      currentGeneration: params.currentGeneration,
      isLive: params.isLive,
      expectedGeneration: params.expectedGeneration,
      expectedStamp: params.expectedStamp
    })
  }

  listDocumentLeaseTargetsForClient(
    clientIdOrPrefix: string
  ): { documentUri: string; matchingClientIds: string[] }[] {
    return collectMatchingClientLeaseTargets(this.documents, clientIdOrPrefix)
  }

  getOpenDocuments(): TrackedOpenDocument[] {
    return [...this.documents.values()].filter((doc) => !doc.isShadowDocument)
  }

  exportOpenDocuments(): SeededLspOpenDocument[] {
    return [...this.documents.values()].map((doc) => ({
      filePath: doc.filePath,
      languageId: doc.languageId,
      documentUri: doc.documentUri,
      syncKind: 'open',
      version: doc.version,
      text: doc.text,
      ...(doc.isShadowDocument ? { isShadowDocument: true } : {}),
      activeClientId: doc.activeClientId,
      clientLeases: [...doc.clientLeases.entries()].map(([id, lease]) => [
        id,
        {
          clientVersion: lease.clientVersion,
          text: lease.text,
          dirty: lease.dirty,
          ...(lease.submittedText !== undefined ? { submittedText: lease.submittedText } : {}),
          ...(lease.seededPlaceholder ? { seededPlaceholder: true } : {})
        }
      ])
    }))
  }

  seedOpenDocuments(items: readonly SeededLspOpenDocument[]): void {
    for (const item of items) {
      if (item.clientLeases && item.clientLeases.length > 0) {
        const seq = this.allocateSeq()
        const clientLeases = new Map<string, LspClientDocumentLease>(
          item.clientLeases.map(([id, lease]) => [id, { ...lease }])
        )
        const activeClientId =
          item.activeClientId && clientLeases.has(item.activeClientId)
            ? item.activeClientId
            : item.clientLeases[0][0]
        this.documents.set(item.documentUri, {
          documentUri: item.documentUri,
          filePath: item.filePath,
          languageId: item.languageId,
          version: item.version ?? 1,
          text: item.text ?? '',
          isShadowDocument: Boolean(item.isShadowDocument),
          mutationSeq: seq,
          lastSentGeneration: 0,
          lastSentSeq: 0,
          replayCoveredSeq: 0,
          activeClientId,
          clientLeases
        })
      } else {
        const { doc } = this.recordOpen(item, DEFAULT_LSP_CLIENT_ID)
        const seeded = doc.clientLeases.get(DEFAULT_LSP_CLIENT_ID)
        if (seeded) {
          seeded.seededPlaceholder = true
        }
      }
    }
  }

  recordOpen(
    params: LspSyncDocumentParams,
    clientId?: string
  ): {
    doc: TrackedOpenDocument
    seq: number
    needsVersionReset: boolean
    serverAction: 'version-reset' | 'full-change' | 'none'
  } {
    const res = applyOpenWithClientLease(this.documents, params, clientId, this.allocateSeq())
    return { ...res, needsVersionReset: res.serverAction === 'version-reset' }
  }

  recordChange(
    params: LspSyncDocumentParams,
    clientId?: string
  ):
    | { duplicate: true }
    | {
        duplicate: false
        doc: TrackedOpenDocument | undefined
        seq: number
        version: number
        contentChanges: LspTextDocumentContentChangeEvent[]
      } {
    return applyChangeWithClientLease(this.documents, params, clientId, this.allocateSeq)
  }

  recordSave(params: LspSyncDocumentParams, clientId?: string): SaveLeaseMutationResult {
    return applySaveWithClientLease(this.documents, params, clientId, this.allocateSeq)
  }

  recordClose(documentUri: string, clientId?: string): CloseLeaseMutationResult {
    const existing = this.documents.get(documentUri)
    const res = applyCloseWithClientLease(this.documents, documentUri, clientId, this.allocateSeq)
    if (res.kind === 'closed' && existing) {
      recordClosedDocumentGenerationHistory(
        this.closedHistoryByUri,
        existing,
        this.evictedClosedFloorByUri
      )
    }
    return res
  }

  getClosedGenerationHistory(
    documentUri: string,
    generation: number
  ): ClosedGenerationDocumentHistory | undefined {
    const entry = this.closedHistoryByUri.get(documentUri)
    return entry?.gen === generation ? entry : undefined
  }

  getEvictedClosedVersionFloor(documentUri: string, generation: number): number | undefined {
    const floor = this.evictedClosedFloorByUri.get(documentUri)
    return floor?.gen === generation ? floor.maxServerVersion : undefined
  }

  replayAllOpen(generation: number, send: (method: string, lspParams: unknown) => void): void {
    this.closedHistoryByUri.clear()
    this.evictedClosedFloorByUri.clear()
    for (const doc of this.documents.values()) {
      doc.serverVersionOffsetInGen = 0
      doc.maxWireVersionInGen = undefined
      doc.minValidWireVersionInGen = doc.version
      send('textDocument/didOpen', {
        textDocument: {
          uri: doc.documentUri,
          languageId: doc.languageId,
          version: doc.version,
          text: doc.text
        }
      })
      recordDeliveredDocumentState(doc, {
        gen: generation,
        serverVersion: doc.version,
        text: doc.text,
        activeClientId: doc.activeClientId
      })
      doc.replayCoveredSeq = doc.mutationSeq
    }
  }

  syncAndDispatch(
    params: LspDocumentCloseDispatchHooks & {
      sync: LspSyncDocumentParams
      clientId?: string
      signal?: AbortSignal
      ensureReady: (signal?: AbortSignal) => Promise<void>
      currentGeneration: () => number
      onActiveChange: () => void
    }
  ): Promise<void> {
    return dispatchTrackedDocumentSync(this, this.documents, params)
  }

  dispatchClose(
    documentUri: string,
    clientId: string | undefined,
    hooks: LspDocumentCloseDispatchHooks
  ): void {
    dispatchTrackedDocumentClose(this, this.documents, documentUri, clientId, hooks)
  }
}
