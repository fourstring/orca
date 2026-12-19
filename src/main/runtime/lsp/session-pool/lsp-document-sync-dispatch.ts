import type { LspSyncDocumentParams } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { matchesLspClientLeasePrefix, normalizeLspClientId } from './lsp-document-client-leases'
import type { LspManagedSession } from './lsp-managed-session'
import type {
  LspDocumentSyncQueue,
  LspSessionDocumentTracker,
  TrackedOpenDocument
} from './lsp-session-document-tracker'
import type { LspSessionPool } from './lsp-session-pool'
import { normalizeLspExecutionHostKey } from './lsp-session-pool-types'

export type LspDocumentCloseDispatchHooks = {
  isLive: () => boolean
  send: (method: string, lspParams: unknown) => void
  onAllClosed: () => void
  onDocumentClosed?: (documentUri: string) => void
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
      hooks.send('textDocument/didChange', {
        textDocument: { uri: documentUri, version: closeOutcome.version },
        contentChanges: [{ text: closeOutcome.text }]
      })
    }
    return
  }
  if (closeOutcome.kind === 'closed') {
    hooks.onDocumentClosed?.(documentUri)
    if (hooks.isLive()) {
      hooks.send('textDocument/didClose', { textDocument: { uri: documentUri } })
    }
    if (documents.size === 0) {
      hooks.onAllClosed()
    }
  }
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
    await params.ensureReady(params.signal)
    const currentDoc = documents.get(sync.documentUri)
    const gen = params.currentGeneration()
    if (
      !currentDoc ||
      (currentDoc.lastSentGeneration === gen && currentDoc.replayCoveredSeq >= seq)
    ) {
      return
    }
    if (currentDoc.lastSentGeneration === gen) {
      if (serverAction === 'version-reset') {
        params.send('textDocument/didClose', { textDocument: { uri: currentDoc.documentUri } })
        params.send('textDocument/didOpen', {
          textDocument: {
            uri: currentDoc.documentUri,
            languageId: currentDoc.languageId,
            version: currentDoc.version,
            text: currentDoc.text
          }
        })
      } else if (serverAction === 'full-change') {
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
    const recorded = tracker.recordChange(sync, clientId)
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
    const { bumpedFullSync, stale, activeTextDiffers } = tracker.recordSave(sync, clientId)
    if (params.isLive()) {
      if (bumpedFullSync) {
        params.send('textDocument/didChange', {
          textDocument: { uri: sync.documentUri, version: bumpedFullSync.version },
          contentChanges: [{ text: bumpedFullSync.text }]
        })
      }
      params.send('textDocument/didSave', {
        textDocument: { uri: sync.documentUri },
        ...(!stale && !activeTextDiffers && sync.text !== undefined ? { text: sync.text } : {})
      })
    }
    return
  }
  if (sync.syncKind === 'close') {
    dispatchTrackedDocumentClose(tracker, documents, sync.documentUri, clientId, params)
  }
}

export function collectMatchingClientLeaseTargets(
  documents: Map<string, TrackedOpenDocument>,
  clientIdOrPrefix: string
): { documentUri: string; matchingClientIds: string[] }[] {
  const targets: { documentUri: string; matchingClientIds: string[] }[] = []
  for (const [documentUri, doc] of documents) {
    const matchingClientIds: string[] = []
    for (const leaseClientId of doc.clientLeases.keys()) {
      if (matchesLspClientLeasePrefix(leaseClientId, clientIdOrPrefix)) {
        matchingClientIds.push(leaseClientId)
      }
    }
    if (matchingClientIds.length > 0) {
      targets.push({ documentUri, matchingClientIds })
    }
  }
  return targets
}

export async function releaseClientLeasesAcrossPool(
  pool: LspSessionPool,
  syncQueue: LspDocumentSyncQueue,
  clientIdOrPrefix: string
): Promise<void> {
  const normalizedPrefix = normalizeLspClientId(clientIdOrPrefix)
  const pending: Promise<void>[] = []
  const byUri = new Map<
    string,
    { sessions: { session: LspManagedSession; matchingClientIds: string[] }[] }
  >()

  for (const session of pool.values()) {
    for (const { documentUri, matchingClientIds } of session.listDocumentLeaseTargetsForClient(
      normalizedPrefix
    )) {
      const hostKey = normalizeLspExecutionHostKey(session.executionHostId)
      const queueKey = `${hostKey}\0${documentUri}`
      const bucket = byUri.get(queueKey) ?? { sessions: [] }
      bucket.sessions.push({ session, matchingClientIds })
      byUri.set(queueKey, bucket)
    }
  }

  for (const [queueKey, { sessions }] of byUri) {
    const uri = queueKey.slice(queueKey.indexOf('\0') + 1)
    pending.push(
      syncQueue.enqueue(queueKey, () => {
        for (const { session, matchingClientIds } of sessions) {
          for (const leaseClientId of matchingClientIds) {
            try {
              session.releaseClientDocumentLease(uri, leaseClientId)
            } catch {
              // Keep releasing remaining leases/sessions even if a stopping session throws.
            }
          }
        }
        return Promise.resolve()
      })
    )
  }
  await Promise.allSettled(pending)
}
