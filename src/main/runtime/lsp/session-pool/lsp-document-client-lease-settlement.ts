import type {
  LspSyncDocumentParams,
  LspSyncDocumentResult
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { createAbortError } from '../jsonrpc-framing/jsonrpc-channel-protocol'
import {
  adoptSeededPlaceholderIfRealClient,
  isStaleSaveForClientLease,
  matchesLspClientLeasePrefix,
  normalizeLspClientId,
  type CloseLeaseMutationResult,
  type SaveLeaseMutationResult
} from './lsp-document-client-leases'
import type { LspManagedSession } from './lsp-managed-session'
import type { LspDocumentSyncQueue, TrackedOpenDocument } from './lsp-session-document-tracker'
import type { LspDocumentSyncWaiterHub } from './lsp-document-sync-waiters'
import type { LspSessionPool } from './lsp-session-pool'
import { normalizeLspExecutionHostKey } from './lsp-session-pool-types'

export type SupervisorScopedSyncParams = LspSyncDocumentParams & {
  executionHostId?: string
  workspaceBoundary?: string
  clientId?: string
  arrivalSeq?: number
  signal?: AbortSignal
}

export function admitPooledDocumentSync(deps: {
  pool: LspSessionPool
  syncQueue: LspDocumentSyncQueue
  syncWaiters: LspDocumentSyncWaiterHub
  params: SupervisorScopedSyncParams
  awaitSync: (
    pool: LspSessionPool,
    syncWaiters: LspDocumentSyncWaiterHub,
    params: SupervisorScopedSyncParams
  ) => Promise<LspSyncDocumentResult>
}): Promise<{ complete: () => Promise<LspSyncDocumentResult> }> {
  const { pool, syncQueue, syncWaiters, params, awaitSync } = deps
  if (params.syncKind === 'await') {
    return Promise.resolve({ complete: () => awaitSync(pool, syncWaiters, params) })
  }
  if (params.clientId && params.syncKind === 'close') {
    syncWaiters.retireWaitersForClient(params.clientId, params.documentUri)
  }
  const queueKey = `${normalizeLspExecutionHostKey(params.executionHostId)}\0${params.documentUri}`
  return syncQueue.enqueue(queueKey, async () => {
    const createIfMissing = params.syncKind === 'open' || params.syncKind === 'change'
    const sessions = await pool.resolveSessions(params, {
      createIfMissing,
      waitForExistingReady: false,
      signal: params.signal
    })
    const pending = sessions.map((session) => {
      const p = session.syncDocument(params, params.signal, params.clientId)
      p.then(undefined, () => {})
      return p
    })
    return {
      complete: () =>
        completeAdmittedDocumentSync({
          sessions,
          pending,
          sync: params,
          clientId: params.clientId,
          signal: params.signal
        })
    }
  })
}

export async function completeAdmittedDocumentSync(params: {
  sessions: readonly LspManagedSession[]
  pending: readonly Promise<void>[]
  sync: LspSyncDocumentParams
  clientId?: string
  signal?: AbortSignal
}): Promise<LspSyncDocumentResult> {
  const { sessions, pending, sync, clientId, signal } = params
  const isSaveOrClose = sync.syncKind === 'save' || sync.syncKind === 'close'
  if (sync.nonBlocking === true) {
    if (signal?.aborted) {
      throw createAbortError(signal.reason)
    }
    const sessionReceipts = sessions.map((s) =>
      s.getClientDocumentSyncReceipt(sync.documentUri, clientId)
    )
    const syncedSessions = (
      isSaveOrClose ? sessions.filter((s) => s.isLive()) : sessionReceipts.filter((r) => r.synced)
    ).map((x) => x.sessionKey)
    return { syncedSessions, sessionReceipts }
  }
  const settled = await Promise.allSettled(pending)
  if (signal?.aborted) {
    throw createAbortError(signal.reason)
  }
  const sessionReceipts = sessions.map((s) =>
    s.getClientDocumentSyncReceipt(sync.documentUri, clientId)
  )
  const syncedSessions = sessions
    .filter(
      (_, idx) =>
        settled[idx].status === 'fulfilled' && (isSaveOrClose || sessionReceipts[idx].synced)
    )
    .map((s) => s.sessionKey)
  return { syncedSessions, sessionReceipts }
}

export function applySaveWithClientLease(
  documents: Map<string, TrackedOpenDocument>,
  params: LspSyncDocumentParams,
  rawClientId: string | undefined,
  nextSeq: () => number
): SaveLeaseMutationResult {
  const clientId = normalizeLspClientId(rawClientId)
  const existing = documents.get(params.documentUri)
  if (!existing) {
    return { ignored: true }
  }
  adoptSeededPlaceholderIfRealClient(existing, clientId, true)
  const lease = existing.clientLeases.get(clientId)
  if (!lease) {
    return { ignored: true }
  }
  const effectiveSavedVersion = params.savedVersion ?? params.version
  const isStaleForClientLease = isStaleSaveForClientLease(lease, params)
  if (!isStaleForClientLease) {
    if (params.text !== undefined) {
      lease.text = params.text
    }
    if (effectiveSavedVersion !== undefined && effectiveSavedVersion > lease.clientVersion) {
      lease.clientVersion = effectiveSavedVersion
    }
    delete lease.submittedText
    lease.dirty = false
  }
  if (params.text === undefined) {
    return isStaleForClientLease ? { stale: true } : {}
  }
  if (!isStaleForClientLease) {
    for (const [otherId, otherLease] of existing.clientLeases) {
      if (otherId !== clientId && !otherLease.dirty && otherLease.text !== params.text) {
        otherLease.submittedText ??= otherLease.text
        otherLease.text = params.text
      }
    }
  }
  const activeLease = existing.clientLeases.get(existing.activeClientId)
  if (!isStaleForClientLease && (existing.activeClientId === clientId || !activeLease?.dirty)) {
    const changed = existing.text !== params.text
    existing.activeClientId = clientId
    if (changed) {
      existing.text = params.text
      existing.mutationSeq = nextSeq()
      existing.version += 1
      return { bumpedFullSync: { version: existing.version, text: existing.text } }
    }
    return {}
  }
  return { stale: isStaleForClientLease, activeTextDiffers: existing.text !== params.text }
}

export function applyCloseWithClientLease(
  documents: Map<string, TrackedOpenDocument>,
  documentUri: string,
  rawClientId: string | undefined,
  nextSeq: () => number
): CloseLeaseMutationResult {
  const existing = documents.get(documentUri)
  if (!existing) {
    return { kind: 'noop' }
  }
  if (rawClientId === undefined && existing.clientLeases.size <= 1) {
    documents.delete(documentUri)
    return { kind: 'closed' }
  }
  const clientId = normalizeLspClientId(rawClientId)
  const adoptedSeed = adoptSeededPlaceholderIfRealClient(existing, clientId)
  const deletedOwn = existing.clientLeases.delete(clientId)
  if (!deletedOwn && !adoptedSeed) {
    return { kind: 'noop' }
  }
  if (existing.clientLeases.size === 0) {
    documents.delete(documentUri)
    return { kind: 'closed' }
  }
  let nextClientId = existing.activeClientId
  let nextLease = existing.clientLeases.get(nextClientId)
  if (!nextLease) {
    for (const [candidateId, candidateLease] of existing.clientLeases) {
      nextClientId = candidateId
      nextLease = candidateLease
      if (candidateLease.dirty) {
        break
      }
    }
  }
  if (!nextLease) {
    documents.delete(documentUri)
    return { kind: 'closed' }
  }
  existing.activeClientId = nextClientId
  if (existing.text !== nextLease.text) {
    existing.version += 1
    existing.text = nextLease.text
    existing.mutationSeq = nextSeq()
    return {
      kind: 'restored-survivor',
      doc: existing,
      version: existing.version,
      text: existing.text
    }
  }
  return { kind: 'retained' }
}

export function evaluateClientLeaseContentSync(params: {
  doc: TrackedOpenDocument | undefined
  rawClientId: string | undefined
  currentGeneration: number
  isLive: boolean
}): { synced: boolean; confirmedClientVersion?: number; documentStamp?: string } {
  const { doc, rawClientId, currentGeneration, isLive } = params
  if (
    !isLive ||
    currentGeneration <= 0 ||
    !doc ||
    doc.lastSentGeneration !== currentGeneration ||
    doc.lastSentSeq !== doc.mutationSeq ||
    doc.lastSentText === undefined
  ) {
    return { synced: false }
  }
  const lease = doc.clientLeases.get(normalizeLspClientId(rawClientId))
  if (!lease || (lease.submittedText ?? lease.text) !== doc.lastSentText) {
    return { synced: false }
  }
  return {
    synced: true,
    confirmedClientVersion: lease.clientVersion,
    ...(doc.lastSentStamp ? { documentStamp: doc.lastSentStamp } : {})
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
