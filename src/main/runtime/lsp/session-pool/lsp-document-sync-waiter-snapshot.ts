import type * as Rpc from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { LspManagedSession } from './lsp-managed-session'

export function buildSessionAwaitSnapshot(
  sessions: readonly LspManagedSession[],
  documentUri: string,
  clientId: string | undefined,
  expectedVersion: number | undefined,
  awaitStatus: NonNullable<Rpc.LspSyncDocumentResult['awaitStatus']>
): Rpc.LspSyncDocumentResult {
  const sessionReceipts = sessions.map((s) => s.getClientDocumentSyncReceipt(documentUri, clientId))
  const syncedSessions =
    awaitStatus === 'unavailable'
      ? []
      : sessionReceipts
          .filter(
            (r) =>
              r.synced &&
              (expectedVersion === undefined || r.confirmedClientVersion === expectedVersion)
          )
          .map((r) => r.sessionKey)
  return { syncedSessions, sessionReceipts, awaitStatus }
}

export function evaluateSessionAwaitProgress(params: {
  sessions: readonly LspManagedSession[]
  documentUri: string
  clientId: string | undefined
  expectedVersion: number | undefined
  knownKeys: ReadonlySet<string>
}): Rpc.LspSyncDocumentResult | null {
  const receipts = params.sessions.map((s) =>
    s.getClientDocumentSyncReceipt(params.documentUri, params.clientId)
  )
  const matchesExpected = (r: Rpc.LspServerDocumentSyncReceipt): boolean =>
    r.synced &&
    (params.expectedVersion === undefined || r.confirmedClientVersion === params.expectedVersion)
  const syncedSessions = receipts.filter(matchesExpected).map((r) => r.sessionKey)
  const hasNewProgress = receipts.some(
    (r) =>
      matchesExpected(r) &&
      !params.knownKeys.has(
        `${r.sessionKey}\0${r.serviceGeneration}\0${r.confirmedClientVersion ?? 0}`
      )
  )
  const allFailed = receipts.every((r) => r.state === 'error' || r.state === 'stopped')
  const allSettled = receipts.every(
    (r) => matchesExpected(r) || r.state === 'error' || r.state === 'stopped'
  )
  if (hasNewProgress) {
    return {
      syncedSessions,
      sessionReceipts: receipts,
      awaitStatus: allSettled ? 'settled' : 'progressed'
    }
  }
  if (allFailed) {
    return { syncedSessions: [], sessionReceipts: receipts, awaitStatus: 'unavailable' }
  }
  return allSettled ? { syncedSessions, sessionReceipts: receipts, awaitStatus: 'settled' } : null
}

export function setBoundedWaiterFloor(
  map: Map<string, number>,
  key: string,
  seq: number,
  maxEntries = 512
): void {
  const prev = map.get(key) ?? 0
  if (seq <= prev) {
    return
  }
  map.delete(key)
  while (map.size >= maxEntries) {
    const oldest = map.keys().next().value
    if (oldest === undefined) {
      break
    }
    map.delete(oldest)
  }
  map.set(key, seq)
}
