import type { LspSyncDocumentParams } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { recordDeliveredDocumentState } from './lsp-document-stamp-ledger'
import type { LspSessionDocumentTracker, TrackedOpenDocument } from './lsp-session-document-tracker'

export {
  collectMatchingClientLeaseTargets,
  releaseClientLeasesAcrossPool
} from './lsp-document-client-lease-settlement'

export type LspDocumentCloseDispatchHooks = {
  isLive: () => boolean
  currentGeneration?: () => number
  send: (method: string, lspParams: unknown) => void
  onAllClosed: () => void
  onDocumentClosed?: (documentUri: string) => void
  onSyncProgress?: (documentUri: string) => void
}

function resolveNextWireVersion(doc: TrackedOpenDocument, logicalVersion: number): number {
  let wireVersion = logicalVersion + (doc.serverVersionOffsetInGen ?? 0)
  if (doc.maxWireVersionInGen !== undefined && wireVersion <= doc.maxWireVersionInGen) {
    wireVersion = doc.maxWireVersionInGen + 1
    doc.serverVersionOffsetInGen = Math.max(0, wireVersion - logicalVersion)
  }
  return wireVersion
}

export function dispatchTrackedDocumentClose(
  tracker: LspSessionDocumentTracker,
  documents: Map<string, TrackedOpenDocument>,
  documentUri: string,
  clientId: string | undefined,
  hooks: LspDocumentCloseDispatchHooks
): void {
  const closeOutcome = tracker.recordClose(documentUri, clientId)
  if (closeOutcome.kind === 'restored-survivor') {
    if (hooks.isLive()) {
      const gen = hooks.currentGeneration?.() ?? closeOutcome.doc.lastSentGeneration
      sendChangeForGeneration(
        closeOutcome.doc,
        documentUri,
        gen,
        closeOutcome.version,
        [{ text: closeOutcome.text }],
        hooks.send
      )
    }
    return void hooks.onSyncProgress?.(documentUri)
  }
  if (closeOutcome.kind === 'closed') {
    hooks.onDocumentClosed?.(documentUri)
    if (hooks.isLive()) {
      hooks.send('textDocument/didClose', { textDocument: { uri: documentUri } })
    }
    if (documents.size === 0) {
      hooks.onAllClosed()
    }
    return void hooks.onSyncProgress?.(documentUri)
  }
  if (closeOutcome.kind === 'retained') {
    hooks.onSyncProgress?.(documentUri)
  }
}

function sendFullOpenForGeneration(
  tracker: LspSessionDocumentTracker,
  doc: TrackedOpenDocument,
  gen: number,
  send: (method: string, lspParams: unknown) => void
): void {
  const priorClosed = tracker.getClosedGenerationHistory(doc.documentUri, gen)
  const evictedFloor = tracker.getEvictedClosedVersionFloor(doc.documentUri, gen)
  const priorMax = Math.max(priorClosed?.maxServerVersion ?? 0, evictedFloor ?? 0)
  const ambiguousPrior = Boolean(
    (evictedFloor ?? 0) > 0 ||
    (priorClosed &&
      (priorClosed.hadMultipleTexts ||
        priorClosed.hadAmbiguousInGen ||
        priorClosed.lastText !== doc.text))
  )
  const minWire = ambiguousPrior ? Math.max(doc.version, priorMax + 1) : doc.version
  doc.serverVersionOffsetInGen = Math.max(0, minWire - doc.version)
  doc.minValidWireVersionInGen = minWire
  const wireVersion = doc.version + doc.serverVersionOffsetInGen
  const textDocument = {
    uri: doc.documentUri,
    languageId: doc.languageId,
    version: wireVersion,
    text: doc.text
  }
  send('textDocument/didOpen', { textDocument })
  recordDeliveredDocumentState(doc, {
    gen,
    serverVersion: wireVersion,
    text: doc.text,
    activeClientId: doc.activeClientId,
    priorClosedInGen: priorClosed,
    evictedClosedFloorInGen: evictedFloor
  })
  doc.replayCoveredSeq = doc.mutationSeq
}

function sendChangeForGeneration(
  doc: TrackedOpenDocument,
  uri: string,
  gen: number,
  version: number,
  contentChanges: unknown,
  send: (method: string, lspParams: unknown) => void
): void {
  const wireVersion = resolveNextWireVersion(doc, version)
  send('textDocument/didChange', { textDocument: { uri, version: wireVersion }, contentChanges })
  recordDeliveredDocumentState(doc, {
    gen,
    serverVersion: wireVersion,
    text: doc.text,
    activeClientId: doc.activeClientId
  })
}

function isSupersededAfterReady(
  currentDoc: TrackedOpenDocument | undefined,
  expectedDoc: TrackedOpenDocument,
  gen: number,
  seq: number
): currentDoc is undefined {
  return (
    !currentDoc ||
    currentDoc !== expectedDoc ||
    (currentDoc.lastSentGeneration === gen &&
      (currentDoc.replayCoveredSeq >= seq || currentDoc.lastSentSeq >= seq))
  )
}

function sendOpenOrChangeOnLiveGeneration(params: {
  tracker: LspSessionDocumentTracker
  doc: TrackedOpenDocument
  gen: number
  serverAction: 'version-reset' | 'full-change' | 'none'
  send: (method: string, lspParams: unknown) => void
}): void {
  const { tracker, doc, gen, serverAction, send } = params
  if (doc.lastSentGeneration === gen) {
    if (serverAction === 'version-reset') {
      const textChanged = doc.lastSentText !== undefined && doc.lastSentText !== doc.text
      if (textChanged || doc.hadTextMutationInGen || doc.hadAmbiguousResetOrSwitchInGen) {
        const minWire = Math.max(doc.version, (doc.maxWireVersionInGen ?? doc.version) + 1)
        doc.serverVersionOffsetInGen = Math.max(0, minWire - doc.version)
        doc.minValidWireVersionInGen = minWire
      }
      const wireVersion = doc.version + (doc.serverVersionOffsetInGen ?? 0)
      send('textDocument/didClose', { textDocument: { uri: doc.documentUri } })
      send('textDocument/didOpen', {
        textDocument: {
          uri: doc.documentUri,
          languageId: doc.languageId,
          version: wireVersion,
          text: doc.text
        }
      })
      recordDeliveredDocumentState(doc, {
        gen,
        serverVersion: wireVersion,
        text: doc.text,
        activeClientId: doc.activeClientId,
        isVersionReset: true
      })
    } else if (serverAction === 'full-change') {
      sendChangeForGeneration(doc, doc.documentUri, gen, doc.version, [{ text: doc.text }], send)
    }
    return
  }
  sendFullOpenForGeneration(tracker, doc, gen, send)
}

export async function dispatchTrackedDocumentSync(
  tracker: LspSessionDocumentTracker,
  documents: Map<string, TrackedOpenDocument>,
  params: LspDocumentCloseDispatchHooks & {
    sync: LspSyncDocumentParams
    clientId?: string
    signal?: AbortSignal
    ensureReady: (signal?: AbortSignal) => Promise<void>
    currentGeneration: () => number
    onActiveChange: () => void
  }
): Promise<void> {
  const { sync, clientId } = params
  if (sync.syncKind === 'open') {
    params.onActiveChange()
    const { doc, seq, serverAction } = tracker.recordOpen(sync, clientId)
    if (params.isLive() && !params.signal?.aborted) {
      sendOpenOrChangeOnLiveGeneration({
        tracker,
        doc,
        gen: params.currentGeneration(),
        serverAction,
        send: params.send
      })
      return void params.onSyncProgress?.(sync.documentUri)
    }
    await params.ensureReady(params.signal)
    const currentDoc = documents.get(sync.documentUri)
    const gen = params.currentGeneration()
    if (!isSupersededAfterReady(currentDoc, doc, gen, seq)) {
      const effectiveAction =
        currentDoc!.mutationSeq > seq && serverAction === 'none' ? 'full-change' : serverAction
      sendOpenOrChangeOnLiveGeneration({
        tracker,
        doc: currentDoc!,
        gen,
        serverAction: effectiveAction,
        send: params.send
      })
    }
    params.onSyncProgress?.(sync.documentUri)
    return
  }
  if (sync.syncKind === 'change') {
    params.onActiveChange()
    const recorded = tracker.recordChange(sync, clientId)
    if (recorded.duplicate) {
      if (!params.isLive()) {
        await params.ensureReady(params.signal)
      }
      return void params.onSyncProgress?.(sync.documentUri)
    }
    const { doc, seq, version, contentChanges } = recorded
    if (!doc) {
      return void params.onSyncProgress?.(sync.documentUri)
    }
    if (params.isLive() && !params.signal?.aborted) {
      const gen = params.currentGeneration()
      if (doc.lastSentGeneration !== gen) {
        sendFullOpenForGeneration(tracker, doc, gen, params.send)
      } else {
        sendChangeForGeneration(doc, sync.documentUri, gen, version, contentChanges, params.send)
      }
      return void params.onSyncProgress?.(sync.documentUri)
    }
    await params.ensureReady(params.signal)
    const currentDoc = documents.get(sync.documentUri)
    const gen = params.currentGeneration()
    if (!isSupersededAfterReady(currentDoc, doc, gen, seq)) {
      if (currentDoc!.lastSentGeneration !== gen) {
        sendFullOpenForGeneration(tracker, currentDoc!, gen, params.send)
      } else {
        const superseded = currentDoc!.mutationSeq !== seq
        const targetVer = superseded ? currentDoc!.version : version
        const changes = superseded ? [{ text: currentDoc!.text }] : contentChanges
        sendChangeForGeneration(currentDoc!, sync.documentUri, gen, targetVer, changes, params.send)
      }
    }
    params.onSyncProgress?.(sync.documentUri)
    return
  }
  if (sync.syncKind === 'save') {
    const { bumpedFullSync, stale, activeTextDiffers, ignored } = tracker.recordSave(sync, clientId)
    if (!ignored && params.isLive()) {
      if (bumpedFullSync) {
        const doc = documents.get(sync.documentUri)
        if (doc) {
          sendChangeForGeneration(
            doc,
            sync.documentUri,
            params.currentGeneration(),
            bumpedFullSync.version,
            [{ text: bumpedFullSync.text }],
            params.send
          )
        } else {
          params.send('textDocument/didChange', {
            textDocument: { uri: sync.documentUri, version: bumpedFullSync.version },
            contentChanges: [{ text: bumpedFullSync.text }]
          })
        }
      }
      const includeText = !stale && !activeTextDiffers && sync.text !== undefined
      params.send('textDocument/didSave', {
        textDocument: { uri: sync.documentUri },
        ...(includeText ? { text: sync.text } : {})
      })
    }
    return void params.onSyncProgress?.(sync.documentUri)
  }
  if (sync.syncKind === 'close') {
    dispatchTrackedDocumentClose(tracker, documents, sync.documentUri, clientId, params)
  }
}
