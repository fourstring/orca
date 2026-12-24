import type {
  LspConfirmedSessionStamp,
  LspServerDocumentSyncReceipt,
  LspSyncDocumentParams,
  LspSyncDocumentResult
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { RuntimeRpcDeadlineError } from '../rpc/calls/abortable-runtime-environment-call'
import { isHostIdentityContinued } from '../rpc/environment-revisions/host-identity-fence'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import type { EvaluableDocSyncEntry } from './lsp-document-ready-evaluator'
import type { MutableTrackedDocSyncEntry } from './lsp-document-sync-mutations'
import type { LspAwaitDocumentReadyUnavailableReason } from './lsp-document-sync-types'
import type { LspOpenDocumentRegistry } from './lsp-open-document-registry'
import {
  peekRouteSupportsPersistentControlLeases,
  resolveRoutePerServerDocumentSyncOutcome
} from './lsp-stale-save-capability'

const MAX_BACKGROUND_AWAIT_ATTEMPTS = 8
const MAX_SINGLE_AWAIT_SLICE_MS = 4_000

export function entryHasAuthoritativeSyncAtVersion(
  entry: MutableTrackedDocSyncEntry | undefined,
  recoveringHosts: ReadonlySet<string>,
  leaseGeneration: number,
  version: number
): boolean {
  return Boolean(
    entry &&
    !recoveringHosts.has(entry.hostKey) &&
    entry.leaseGeneration === leaseGeneration &&
    entry.targetVersion === version &&
    entry.hasAuthoritativeReceipt &&
    entry.terminalUnavailableReason === null
  )
}

export function entryHasCoveredServerReceiptAtVersion(
  entry: MutableTrackedDocSyncEntry | undefined,
  leaseGeneration: number,
  version: number
): boolean {
  if (
    !entry ||
    entry.leaseGeneration !== leaseGeneration ||
    entry.targetVersion !== version ||
    !entry.hasAuthoritativeReceipt ||
    entry.terminalUnavailableReason !== null
  ) {
    return false
  }
  for (const server of entry.servers.values()) {
    if (server.state !== 'error' && server.state !== 'stopped') {
      return true
    }
  }
  return false
}

export function hasPendingDocumentSyncServers(entry: EvaluableDocSyncEntry): boolean {
  if (!entry.hasAuthoritativeReceipt) {
    return true
  }
  for (const server of entry.servers.values()) {
    if (!server.synced && server.state !== 'error' && server.state !== 'stopped') {
      return true
    }
  }
  return false
}

export function startBackgroundDocumentSyncAwait(params: {
  entry: MutableTrackedDocSyncEntry
  isEntryActive: () => boolean
  isHostRecovering: () => boolean
  hasWaiters: () => boolean
  openDocuments: LspOpenDocumentRegistry
  resolvePerServerDocumentSyncOutcome?: (
    route: HostRoute
  ) => Promise<'supported' | 'unsupported' | 'probe_failed'>
  callAwaitDocumentSync: (
    route: HostRoute,
    syncParams: LspSyncDocumentParams,
    signal: AbortSignal,
    callTimeoutMs: number
  ) => Promise<LspSyncDocumentResult>
  applyReceipts: (
    receipts: readonly LspServerDocumentSyncReceipt[],
    terminalReason: LspAwaitDocumentReadyUnavailableReason | null
  ) => void
  wakeWaiters: () => void
}): void {
  const { entry } = params
  const now = Date.now()
  if (
    !params.isEntryActive() ||
    entry.waitAbort !== null ||
    params.isHostRecovering() ||
    Boolean(params.openDocuments.getDocument(entry.route, entry.documentUri)?.needsLeaseRebuild) ||
    entry.precision === 'legacy-batch' ||
    peekRouteSupportsPersistentControlLeases(entry.route) === false ||
    entry.awaitSettledEpoch === entry.progressEpoch ||
    entry.awaitAttemptsForVersion >= MAX_BACKGROUND_AWAIT_ATTEMPTS ||
    now >= entry.awaitDeadlineAt
  ) {
    if (
      entry.awaitSettledEpoch !== entry.progressEpoch &&
      (entry.awaitAttemptsForVersion >= MAX_BACKGROUND_AWAIT_ATTEMPTS ||
        now >= entry.awaitDeadlineAt)
    ) {
      entry.awaitSettledEpoch = entry.progressEpoch
    }
    return
  }
  const abort = new AbortController()
  entry.waitAbort = abort
  const targetGen = entry.leaseGeneration
  const targetVersion = entry.targetVersion
  const isStillCurrent = (): boolean =>
    !abort.signal.aborted &&
    params.isEntryActive() &&
    entry.leaseGeneration === targetGen &&
    entry.targetVersion === targetVersion

  void (async () => {
    try {
      const capOutcome = params.resolvePerServerDocumentSyncOutcome
        ? await params.resolvePerServerDocumentSyncOutcome(entry.route)
        : await resolveRoutePerServerDocumentSyncOutcome(entry.route)
      if (!isStillCurrent()) {
        return
      }
      const hasExactEvidence =
        entry.receivedExactServerReceipt ||
        Array.from(entry.servers.values()).some(
          (s) => s.precision === 'exact-content' && (s.synced || Boolean(s.documentStamp))
        )
      if (capOutcome === 'probe_failed') {
        if (!hasExactEvidence) {
          entry.hasAuthoritativeReceipt = true
          entry.terminalUnavailableReason ??= 'sync_unconfirmed'
        }
        entry.awaitSettledEpoch = entry.progressEpoch
        return
      }
      if (
        capOutcome === 'unsupported' ||
        peekRouteSupportsPersistentControlLeases(entry.route) === false
      ) {
        if (!hasExactEvidence) {
          entry.precision = 'legacy-batch'
          entry.hasAuthoritativeReceipt = true
          entry.terminalUnavailableReason ??= 'sync_unconfirmed'
        }
        entry.awaitSettledEpoch = entry.progressEpoch
        return
      }
      while (entry.awaitAttemptsForVersion < MAX_BACKGROUND_AWAIT_ATTEMPTS) {
        if (
          !isStillCurrent() ||
          params.isHostRecovering() ||
          !isHostIdentityContinued(entry.fence)
        ) {
          return
        }
        const remainingMs = entry.awaitDeadlineAt - Date.now()
        if (remainingMs <= 0) {
          entry.hasAuthoritativeReceipt = true
          entry.terminalUnavailableReason ??= 'timeout'
          entry.awaitSettledEpoch = entry.progressEpoch
          return
        }
        const doc = params.openDocuments.getDocument(entry.route, entry.documentUri)
        if (
          !doc ||
          params.openDocuments.getOpenGeneration(entry.route, entry.documentUri) !== targetGen
        ) {
          return
        }
        if (
          entry.hasAuthoritativeReceipt &&
          !hasPendingDocumentSyncServers(entry) &&
          !params.hasWaiters()
        ) {
          entry.awaitSettledEpoch = entry.progressEpoch
          return
        }
        const epochBeforeCall = entry.progressEpoch
        entry.awaitAttemptsForVersion += 1
        const sliceTimeoutMs = Math.max(50, Math.min(MAX_SINGLE_AWAIT_SLICE_MS, remainingMs))
        const callTimeoutMs = Math.min(
          MAX_SINGLE_AWAIT_SLICE_MS + 1_500,
          Math.max(250, sliceTimeoutMs + 1_000)
        )
        const knownConfirmed: LspConfirmedSessionStamp[] = []
        for (const s of entry.servers.values()) {
          if (s.synced && s.confirmedVersion === targetVersion) {
            knownConfirmed.push({
              sessionKey: s.sessionKey,
              serviceGeneration: s.serviceGeneration,
              confirmedClientVersion: targetVersion
            })
          }
        }
        let res: LspSyncDocumentResult
        try {
          res = await params.callAwaitDocumentSync(
            entry.route,
            {
              ...(doc.worktree ? { worktree: doc.worktree } : {}),
              ...(doc.folderPath ? { folderPath: doc.folderPath } : {}),
              filePath: doc.filePath,
              languageId: doc.languageId,
              documentUri: entry.documentUri,
              syncKind: 'await',
              expectedVersion: targetVersion,
              ...(knownConfirmed.length > 0 ? { knownConfirmed } : {}),
              timeoutMs: sliceTimeoutMs,
              ...(doc.isShadowDocument ? { isShadowDocument: true } : {})
            },
            abort.signal,
            callTimeoutMs
          )
        } catch (err) {
          if (err instanceof RuntimeRpcDeadlineError && isStillCurrent()) {
            if (Date.now() >= entry.awaitDeadlineAt) {
              entry.hasAuthoritativeReceipt = true
              entry.terminalUnavailableReason ??= 'timeout'
              entry.awaitSettledEpoch = entry.progressEpoch
              return
            }
            continue
          }
          throw err
        }
        if (!isStillCurrent()) {
          return
        }
        const status = res.awaitStatus ?? 'settled'
        const terminal =
          status === 'no_sessions'
            ? 'no_matching_sessions'
            : status === 'unavailable'
              ? 'session_error'
              : null
        params.applyReceipts(res.sessionReceipts ?? [], terminal)
        if (
          status === 'no_sessions' ||
          status === 'unavailable' ||
          status === 'settled' ||
          !hasPendingDocumentSyncServers(entry)
        ) {
          entry.awaitSettledEpoch = entry.progressEpoch
          return
        }
        if (status === 'timeout') {
          if (Date.now() >= entry.awaitDeadlineAt) {
            entry.terminalUnavailableReason ??= 'timeout'
            entry.awaitSettledEpoch = entry.progressEpoch
            return
          }
          continue
        }
        if (entry.progressEpoch === epochBeforeCall) {
          entry.awaitSettledEpoch = entry.progressEpoch
          return
        }
      }
      entry.awaitSettledEpoch = entry.progressEpoch
    } catch {
      if (isStillCurrent() && !abort.signal.aborted) {
        entry.hasAuthoritativeReceipt = true
        entry.terminalUnavailableReason ??= 'sync_unconfirmed'
        entry.awaitSettledEpoch = entry.progressEpoch
      }
    } finally {
      if (entry.waitAbort === abort) {
        entry.waitAbort = null
      }
      params.wakeWaiters()
    }
  })()
}
