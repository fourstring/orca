import type {
  LspSyncDocumentParams,
  LspTextDocumentContentChangeEvent
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { applyTextDocumentContentChanges } from './lsp-client-capabilities'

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
  replayCoveredSeq: number
}

export class LspSessionDocumentTracker {
  private readonly documents = new Map<string, TrackedOpenDocument>()
  private nextMutationSeq = 0

  get totalCount(): number {
    return this.documents.size
  }

  get realDocumentCount(): number {
    let count = 0
    for (const doc of this.documents.values()) {
      if (!doc.isShadowDocument) {
        count += 1
      }
    }
    return count
  }

  isShadow(documentUri: string): boolean {
    return Boolean(this.documents.get(documentUri)?.isShadowDocument)
  }

  hasOpenDocument(documentUri: string, includeShadow: boolean = true): boolean {
    const doc = this.documents.get(documentUri)
    if (!doc) {
      return false
    }
    return includeShadow || !doc.isShadowDocument
  }

  exportOpenDocuments(): LspSyncDocumentParams[] {
    return [...this.documents.values()].map((doc) => ({
      filePath: doc.filePath,
      languageId: doc.languageId,
      documentUri: doc.documentUri,
      syncKind: 'open',
      version: doc.version,
      text: doc.text,
      ...(doc.isShadowDocument ? { isShadowDocument: true } : {})
    }))
  }

  seedOpenDocuments(items: readonly LspSyncDocumentParams[]): void {
    for (const item of items) {
      this.recordOpen(item)
    }
  }

  recordOpen(params: LspSyncDocumentParams): {
    doc: TrackedOpenDocument
    seq: number
    needsVersionReset: boolean
  } {
    const seq = ++this.nextMutationSeq
    const previous = this.documents.get(params.documentUri)
    const targetVersion = params.version ?? (previous ? previous.version + 1 : 1)
    const needsVersionReset = previous !== undefined && targetVersion <= previous.version
    const doc: TrackedOpenDocument = {
      documentUri: params.documentUri,
      filePath: params.filePath,
      languageId: params.languageId,
      version: targetVersion,
      text: params.text ?? '',
      isShadowDocument: Boolean(params.isShadowDocument),
      mutationSeq: seq,
      lastSentGeneration: previous?.lastSentGeneration ?? 0,
      replayCoveredSeq: previous?.replayCoveredSeq ?? 0
    }
    this.documents.set(params.documentUri, doc)
    return { doc, seq, needsVersionReset }
  }

  recordChange(params: LspSyncDocumentParams):
    | { duplicate: true }
    | {
        duplicate: false
        doc: TrackedOpenDocument | undefined
        seq: number
        version: number
        contentChanges: LspTextDocumentContentChangeEvent[]
      } {
    const existing = this.documents.get(params.documentUri)
    if (existing && params.version !== undefined && params.version <= existing.version) {
      // Keep client version strictly authoritative; drop duplicate/retried changes without bumping version.
      return { duplicate: true }
    }

    const seq = ++this.nextMutationSeq
    const rawChanges =
      params.contentChanges ?? (params.text !== undefined ? [{ text: params.text }] : [])

    if (!existing) {
      return {
        duplicate: false,
        doc: undefined,
        seq,
        version: params.version ?? 1,
        contentChanges: rawChanges
      }
    }

    const nextVersion = params.version ?? existing.version + 1
    existing.version = nextVersion
    existing.text = applyTextDocumentContentChanges(existing.text, rawChanges)
    existing.mutationSeq = seq
    return {
      duplicate: false,
      doc: existing,
      seq,
      version: nextVersion,
      contentChanges: rawChanges
    }
  }

  recordSave(params: LspSyncDocumentParams): void {
    const existing = this.documents.get(params.documentUri)
    if (existing && params.text !== undefined) {
      existing.text = params.text
      existing.mutationSeq = ++this.nextMutationSeq
    }
  }

  recordClose(documentUri: string): boolean {
    return this.documents.delete(documentUri)
  }

  replayAllOpen(generation: number, send: (method: string, lspParams: unknown) => void): void {
    for (const doc of this.documents.values()) {
      send('textDocument/didOpen', {
        textDocument: {
          uri: doc.documentUri,
          languageId: doc.languageId,
          version: doc.version,
          text: doc.text
        }
      })
      doc.lastSentGeneration = generation
      doc.replayCoveredSeq = doc.mutationSeq
    }
  }

  async syncAndDispatch(params: {
    sync: LspSyncDocumentParams
    signal?: AbortSignal
    ensureReady: (signal?: AbortSignal) => Promise<void>
    currentGeneration: () => number
    isLive: () => boolean
    send: (method: string, lspParams: unknown) => void
    onActiveChange: () => void
    onAllClosed: () => void
    onDocumentClosed?: (documentUri: string) => void
  }): Promise<void> {
    const { sync } = params
    if (sync.syncKind === 'open') {
      params.onActiveChange()
      const { doc, seq, needsVersionReset } = this.recordOpen(sync)
      await params.ensureReady(params.signal)
      const currentDoc = this.documents.get(sync.documentUri)
      const gen = params.currentGeneration()
      if (
        !currentDoc ||
        (currentDoc.lastSentGeneration === gen && currentDoc.replayCoveredSeq >= seq)
      ) {
        return
      }
      if (currentDoc.lastSentGeneration === gen) {
        if (needsVersionReset) {
          params.send('textDocument/didClose', { textDocument: { uri: currentDoc.documentUri } })
          params.send('textDocument/didOpen', {
            textDocument: {
              uri: currentDoc.documentUri,
              languageId: currentDoc.languageId,
              version: currentDoc.version,
              text: currentDoc.text
            }
          })
        } else {
          params.send('textDocument/didChange', {
            textDocument: { uri: currentDoc.documentUri, version: currentDoc.version },
            contentChanges: [{ text: currentDoc.text }]
          })
        }
      } else {
        params.send('textDocument/didOpen', {
          textDocument: {
            uri: doc.documentUri,
            languageId: currentDoc.languageId,
            version: currentDoc.version,
            text: currentDoc.text
          }
        })
      }
      currentDoc.lastSentGeneration = gen
      return
    }
    if (sync.syncKind === 'change') {
      params.onActiveChange()
      const recorded = this.recordChange(sync)
      await params.ensureReady(params.signal)
      if (recorded.duplicate) {
        return
      }
      const { doc, seq, version, contentChanges } = recorded
      const gen = params.currentGeneration()
      if (doc && doc.lastSentGeneration === gen && doc.replayCoveredSeq >= seq) {
        return
      }
      if (doc && doc.lastSentGeneration !== gen) {
        params.send('textDocument/didOpen', {
          textDocument: {
            uri: doc.documentUri,
            languageId: doc.languageId,
            version: doc.version,
            text: doc.text
          }
        })
        doc.lastSentGeneration = gen
        doc.replayCoveredSeq = doc.mutationSeq
        return
      }
      params.send('textDocument/didChange', {
        textDocument: { uri: sync.documentUri, version },
        contentChanges
      })
      if (doc) {
        doc.lastSentGeneration = gen
      }
      return
    }
    if (sync.syncKind === 'save') {
      this.recordSave(sync)
      if (params.isLive()) {
        params.send('textDocument/didSave', {
          textDocument: { uri: sync.documentUri },
          ...(sync.text !== undefined ? { text: sync.text } : {})
        })
      }
      return
    }
    if (sync.syncKind === 'close') {
      const removed = this.recordClose(sync.documentUri)
      params.onDocumentClosed?.(sync.documentUri)
      if (removed && params.isLive()) {
        params.send('textDocument/didClose', { textDocument: { uri: sync.documentUri } })
      }
      if (this.documents.size === 0) {
        params.onAllClosed()
      }
    }
  }
}
