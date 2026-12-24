import { normalizeLspUriForMatch } from '../../../../shared/lsp/uri-mapping/lsp-document-uri-codec'
import type * as Rpc from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { createAbortError } from '../jsonrpc-framing/jsonrpc-channel-protocol'
import {
  admitPooledDocumentSync as admitPooledSync,
  completeAdmittedDocumentSync,
  type SupervisorScopedSyncParams
} from './lsp-document-client-lease-settlement'
import { matchesLspClientLeasePrefix, normalizeLspClientId } from './lsp-document-client-leases'
import {
  buildSessionAwaitSnapshot,
  evaluateSessionAwaitProgress,
  setBoundedWaiterFloor
} from './lsp-document-sync-waiter-snapshot'
import type { LspManagedSession } from './lsp-managed-session'
import type { LspDocumentSyncQueue } from './lsp-session-document-tracker'
import type { LspSessionPool } from './lsp-session-pool'

export { completeAdmittedDocumentSync, type SupervisorScopedSyncParams }

const DEFAULT_AWAIT_SYNC_TIMEOUT_MS = 15_000
const MAX_AWAIT_SYNC_TIMEOUT_MS = 30_000

export function admitPooledDocumentSync(deps: {
  pool: LspSessionPool
  syncQueue: LspDocumentSyncQueue
  syncWaiters: LspDocumentSyncWaiterHub
  params: SupervisorScopedSyncParams
}): Promise<{ complete: () => Promise<Rpc.LspSyncDocumentResult> }> {
  return admitPooledSync({ ...deps, awaitSync: awaitPooledDocumentSync })
}

export async function awaitPooledDocumentSync(
  pool: LspSessionPool,
  syncWaiters: LspDocumentSyncWaiterHub,
  params: SupervisorScopedSyncParams
): Promise<Rpc.LspSyncDocumentResult> {
  const ticket = syncWaiters.claimWaiterSlot({
    rawClientId: params.clientId,
    documentUri: params.documentUri,
    serverId: params.serverId,
    arrivalSeq: params.arrivalSeq,
    signal: params.signal
  })
  try {
    const sessions = await pool.resolveSessions(params, {
      createIfMissing: !ticket.retired,
      waitForExistingReady: false,
      serverId: params.serverId,
      signal: params.signal
    })
    return await syncWaiters.awaitSessionsSync({
      ...params,
      ticket,
      sessions,
      expectedVersion: params.expectedVersion ?? params.version
    })
  } finally {
    syncWaiters.releaseWaiterTicket(ticket)
  }
}

export type LspDocumentSyncWaiterTicket = {
  readonly seq: number
  readonly slotKey: string | null
  readonly clientId: string | null
  readonly uriKey: string
  retired: boolean
}

export class LspDocumentSyncWaiterHub {
  private readonly waiters = new Set<() => void>()
  private readonly pendingTickets = new Set<LspDocumentSyncWaiterTicket>()
  private readonly slotFloorSeq = new Map<string, number>()
  private readonly docFloorSeq = new Map<string, number>()
  private readonly clientFloorSeq = new Map<string, number>()
  private readonly activeLeaseWaiters = new Map<
    string,
    { seq: number; clientId: string; uriKey: string; settleSuperseded: () => void }
  >()
  private nextWaiterSeq = 0
  private disposed = false

  issueArrivalSeq(): number {
    return ++this.nextWaiterSeq
  }

  private getEffectiveFloorSeq(clientId: string, uriKey: string, slotKey: string): number {
    const slotFloor = this.slotFloorSeq.get(slotKey) ?? 0
    const docFloor = this.docFloorSeq.get(`${clientId}\0${uriKey}`) ?? 0
    const exactClientFloor = this.clientFloorSeq.get(clientId) ?? 0
    const sepIdx = clientId.indexOf('\0')
    const prefixFloor =
      sepIdx !== -1 ? (this.clientFloorSeq.get(clientId.slice(0, sepIdx)) ?? 0) : 0
    return Math.max(slotFloor, docFloor, exactClientFloor, prefixFloor)
  }

  claimWaiterSlot(params: {
    rawClientId?: string
    documentUri: string
    serverId?: string
    arrivalSeq?: number
    signal?: AbortSignal
  }): LspDocumentSyncWaiterTicket {
    if (params.signal?.aborted) {
      throw createAbortError(params.signal.reason)
    }
    const seq = params.arrivalSeq ?? this.issueArrivalSeq()
    const clientId = params.rawClientId ? normalizeLspClientId(params.rawClientId) : null
    const uriKey = normalizeLspUriForMatch(params.documentUri)
    const slotKey = clientId ? `${clientId}\0${uriKey}\0${params.serverId ?? '*'}` : null
    const retired =
      this.disposed ||
      (clientId !== null &&
        slotKey !== null &&
        seq <= this.getEffectiveFloorSeq(clientId, uriKey, slotKey))
    const ticket = { seq, slotKey, clientId, uriKey, retired }
    this.pendingTickets.add(ticket)
    return ticket
  }

  releaseWaiterTicket(ticket: LspDocumentSyncWaiterTicket): void {
    this.pendingTickets.delete(ticket)
  }

  notifyProgress(): void {
    Array.from(this.waiters).forEach((wake) => wake())
  }

  retireWaitersForClient(clientIdOrPrefix: string, documentUri?: string): void {
    const retireSeq = this.issueArrivalSeq()
    const normalizedPrefix = normalizeLspClientId(clientIdOrPrefix)
    const targetUriKey = documentUri !== undefined ? normalizeLspUriForMatch(documentUri) : null
    if (targetUriKey !== null) {
      setBoundedWaiterFloor(this.docFloorSeq, `${normalizedPrefix}\0${targetUriKey}`, retireSeq)
    } else {
      setBoundedWaiterFloor(this.clientFloorSeq, normalizedPrefix, retireSeq, 256)
    }
    const matchesTarget = (cId: string | null, uKey: string): boolean =>
      cId !== null &&
      matchesLspClientLeasePrefix(cId, clientIdOrPrefix) &&
      (targetUriKey === null || uKey === targetUriKey)
    this.pendingTickets.forEach((p) => {
      if (matchesTarget(p.clientId, p.uriKey) && p.seq <= retireSeq) {
        p.retired = true
      }
    })
    for (const entry of Array.from(this.activeLeaseWaiters.values())) {
      if (matchesTarget(entry.clientId, entry.uriKey) && entry.seq <= retireSeq) {
        entry.settleSuperseded()
      }
    }
  }

  dispose(): void {
    this.disposed = true
    this.pendingTickets.forEach((p) => {
      p.retired = true
    })
    this.notifyProgress()
    this.waiters.clear()
    this.activeLeaseWaiters.clear()
    this.slotFloorSeq.clear()
    this.docFloorSeq.clear()
    this.clientFloorSeq.clear()
  }

  awaitSessionsSync(params: {
    ticket?: LspDocumentSyncWaiterTicket
    sessions: readonly LspManagedSession[]
    documentUri: string
    serverId?: string
    clientId?: string
    expectedVersion?: number
    knownConfirmed?: readonly Rpc.LspConfirmedSessionStamp[]
    timeoutMs?: number
    signal?: AbortSignal
  }): Promise<Rpc.LspSyncDocumentResult> {
    if (params.signal?.aborted) {
      return Promise.reject(createAbortError(params.signal.reason))
    }
    if (params.sessions.length === 0) {
      return Promise.resolve({
        syncedSessions: [],
        sessionReceipts: [],
        awaitStatus: 'no_sessions'
      })
    }
    const snap = (status: NonNullable<Rpc.LspSyncDocumentResult['awaitStatus']>) =>
      buildSessionAwaitSnapshot(
        params.sessions,
        params.documentUri,
        params.clientId,
        params.expectedVersion,
        status
      )
    if (this.disposed) {
      return Promise.resolve(snap('unavailable'))
    }
    const knownKeys = new Set(
      (params.knownConfirmed ?? []).map(
        (k) => `${k.sessionKey}\0${k.serviceGeneration}\0${k.confirmedClientVersion}`
      )
    )
    const evaluate = (): Rpc.LspSyncDocumentResult | null =>
      evaluateSessionAwaitProgress({
        sessions: params.sessions,
        documentUri: params.documentUri,
        clientId: params.clientId,
        expectedVersion: params.expectedVersion,
        knownKeys
      })

    const normalizedClientId = params.clientId ? normalizeLspClientId(params.clientId) : null
    const uriKey = normalizeLspUriForMatch(params.documentUri)
    const slotKey =
      params.ticket?.slotKey ??
      (normalizedClientId ? `${normalizedClientId}\0${uriKey}\0${params.serverId ?? '*'}` : null)
    const ticketSeq = params.ticket ? params.ticket.seq : this.issueArrivalSeq()
    const floor =
      normalizedClientId !== null && slotKey !== null
        ? this.getEffectiveFloorSeq(normalizedClientId, uriKey, slotKey)
        : 0
    if (params.ticket?.retired || (slotKey !== null && ticketSeq <= floor)) {
      return Promise.resolve(snap('settled'))
    }
    if (normalizedClientId && slotKey) {
      setBoundedWaiterFloor(this.slotFloorSeq, slotKey, ticketSeq)
      this.pendingTickets.forEach((p) => {
        if (p.slotKey === slotKey && p.seq < ticketSeq) {
          p.retired = true
        }
      })
      const active = this.activeLeaseWaiters.get(slotKey)
      if (active && active.seq < ticketSeq) {
        active.settleSuperseded()
      }
    }

    const immediate = evaluate()
    if (immediate) {
      return Promise.resolve(immediate)
    }

    const budgetMs = Math.min(
      Math.max(1, params.timeoutMs ?? DEFAULT_AWAIT_SYNC_TIMEOUT_MS),
      MAX_AWAIT_SYNC_TIMEOUT_MS
    )
    return new Promise<Rpc.LspSyncDocumentResult>((resolve, reject) => {
      let settled = false
      const finish = (fn: () => void): void => {
        if (!settled) {
          settled = true
          cleanup()
          fn()
        }
      }
      const slotEntry = normalizedClientId
        ? {
            seq: ticketSeq,
            clientId: normalizedClientId,
            uriKey,
            settleSuperseded: () => finish(() => resolve(snap('settled')))
          }
        : null
      const cleanup = (): void => {
        clearTimeout(timer)
        this.waiters.delete(check)
        params.signal?.removeEventListener('abort', onAbort)
        if (slotKey && slotEntry && this.activeLeaseWaiters.get(slotKey) === slotEntry) {
          this.activeLeaseWaiters.delete(slotKey)
        }
      }
      const check = (): void => {
        if (settled) {
          return
        }
        if (params.signal?.aborted) {
          return finish(() => reject(createAbortError(params.signal?.reason)))
        }
        const next = evaluate()
        if (next || this.disposed) {
          finish(() => resolve(next ?? snap('unavailable')))
        }
      }
      const onAbort = (): void => finish(() => reject(createAbortError(params.signal?.reason)))
      const timer = setTimeout(() => finish(() => resolve(snap('timeout'))), budgetMs)
      timer.unref?.()
      if (slotKey && slotEntry) {
        this.activeLeaseWaiters.set(slotKey, slotEntry)
      }
      this.waiters.add(check)
      params.signal?.addEventListener('abort', onAbort, { once: true })
      check()
    })
  }
}
