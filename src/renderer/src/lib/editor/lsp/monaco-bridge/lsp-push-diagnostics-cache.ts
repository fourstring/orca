import type { LspDiagnostic } from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type {
  LspDiagnosticsPushEvent,
  LspDocumentServerSyncState,
  LspDocumentSyncSnapshot,
  LspRuntimeClient
} from '../../../../runtime/lsp/lsp-runtime-client'
import type { LspModelContext } from './lsp-model-context-store'
import {
  captureHostIdentityFence,
  isHostIdentityFenceCurrent,
  type HostIdentityFence
} from '../../../../runtime/rpc/environment-revisions/host-identity-fence'

export const MAX_CACHED_PUSH_DOCUMENTS = 128
const MAX_PENDING_STAMPS = 4

export type PushDiagnosticsCacheEntry = {
  version: number
  leaseGeneration: number
  sessionKey: string
  serviceGeneration: number
  documentStamp?: string
  precision: LspDocumentServerSyncState['precision']
  restartCount?: number
  fence: HostIdentityFence
  diagnostics: readonly LspDiagnostic[]
}

export function hasLiveDiagnosticSession(
  client: LspRuntimeClient,
  context: LspModelContext,
  serverId: string,
  proof: Pick<
    PushDiagnosticsCacheEntry,
    'sessionKey' | 'serviceGeneration' | 'precision' | 'restartCount'
  >
): boolean {
  const { route, languageId, filePath } = context
  const live = client.getSessionsForScope({ route, languageId, filePath, serverId })
  const legacy = proof.precision === 'legacy-batch'
  if (
    legacy &&
    (client.supportsPerServerDocumentSync?.(route) === true ||
      live.filter((session) => session.serverId === serverId).length !== 1)
  ) {
    return false
  }
  return live.some(
    (session) =>
      session.sessionKey === proof.sessionKey &&
      session.serverId === serverId &&
      (!legacy || session.restartCount === proof.restartCount) &&
      (session.state === 'ready' || session.state === 'indexing') &&
      (session.serviceGeneration === undefined ||
        session.serviceGeneration === proof.serviceGeneration)
  )
}

function confirmedLegacyServer(
  event: LspDiagnosticsPushEvent,
  snapshot: LspDocumentSyncSnapshot
): LspDocumentServerSyncState | undefined {
  if (
    event.documentStamp !== undefined ||
    event.serviceGeneration !== undefined ||
    snapshot.hostRecovering ||
    !isHostIdentityFenceCurrent(snapshot.fence) ||
    !Number.isSafeInteger(event.version) ||
    event.version !== snapshot.targetVersion
  ) {
    return undefined
  }
  const matches = snapshot.servers.filter((server) => server.serverId === event.serverId)
  const [server] = matches
  return matches.length === 1 &&
    server.precision === 'legacy-batch' &&
    server.documentStamp === undefined &&
    server.sessionKey === event.sessionKey &&
    server.synced &&
    server.confirmedVersion === event.version &&
    (server.state === 'ready' || server.state === 'indexing')
    ? server
    : undefined
}

export class LspPushDiagnosticsCache {
  private readonly byDocKey = new Map<string, Map<string, PushDiagnosticsCacheEntry[]>>()

  constructor(private readonly maxDocuments: number = MAX_CACHED_PUSH_DOCUMENTS) {}

  get size(): number {
    return this.byDocKey.size
  }

  record(
    docKey: string,
    event: LspDiagnosticsPushEvent,
    snapshot: LspDocumentSyncSnapshot,
    acceptLegacy: (server: LspDocumentServerSyncState) => boolean
  ): boolean {
    const { documentStamp, sessionKey, serverId, diagnostics } = event
    const legacy = confirmedLegacyServer(event, snapshot)
    if (legacy && !acceptLegacy(legacy)) {
      return false
    }
    const serviceGeneration = legacy?.serviceGeneration ?? event.serviceGeneration
    if (
      (!legacy && (typeof documentStamp !== 'string' || !documentStamp)) ||
      serviceGeneration === undefined ||
      !Number.isSafeInteger(serviceGeneration) ||
      serviceGeneration < 0
    ) {
      return false
    }
    const confirmed = snapshot.servers.find(
      (server) =>
        server.serverId === serverId &&
        server.synced &&
        server.confirmedVersion === snapshot.targetVersion
    )
    if (
      confirmed &&
      (confirmed.precision !== (legacy ? 'legacy-batch' : 'exact-content') ||
        confirmed.sessionKey !== sessionKey ||
        confirmed.serviceGeneration !== serviceGeneration ||
        confirmed.documentStamp !== documentStamp)
    ) {
      return false
    }
    const perServer = this.byDocKey.get(docKey) ?? new Map<string, PushDiagnosticsCacheEntry[]>()
    this.byDocKey.delete(docKey)
    this.byDocKey.set(docKey, perServer)
    while (this.byDocKey.size > this.maxDocuments) {
      const oldestKey = this.byDocKey.keys().next().value
      if (oldestKey === undefined) {
        break
      }
      this.byDocKey.delete(oldestKey)
    }
    const current: PushDiagnosticsCacheEntry = {
      version: snapshot.targetVersion,
      leaseGeneration: snapshot.leaseGeneration,
      fence: captureHostIdentityFence(snapshot.route),
      serviceGeneration,
      documentStamp,
      precision: legacy ? 'legacy-batch' : 'exact-content',
      restartCount: legacy?.restartCount,
      sessionKey,
      diagnostics
    }
    const pending = perServer.get(serverId) ?? []
    const others = pending.filter(
      (entry) =>
        entry.sessionKey !== sessionKey ||
        entry.serviceGeneration !== serviceGeneration ||
        entry.documentStamp !== documentStamp
    )
    perServer.set(serverId, [current, ...others].slice(0, MAX_PENDING_STAMPS))
    return true
  }

  prune(docKey: string, snapshot: LspDocumentSyncSnapshot): void {
    const entries = this.byDocKey.get(docKey)
    if (!entries) {
      return
    }
    for (const [serverId, pending] of entries) {
      const current = pending.filter(
        (entry) =>
          entry.leaseGeneration === snapshot.leaseGeneration &&
          entry.version === snapshot.targetVersion &&
          isHostIdentityFenceCurrent(entry.fence)
      )
      if (!current.length) {
        this.deleteServerFromDocument(docKey, serverId)
      } else if (current.length !== pending.length) {
        entries.set(serverId, current)
      }
    }
  }

  confirmed(
    docKey: string,
    snapshot: LspDocumentSyncSnapshot,
    onlyServerId?: string
  ): Map<string, PushDiagnosticsCacheEntry> {
    const matches = new Map<string, PushDiagnosticsCacheEntry>()
    this.prune(docKey, snapshot)
    const entries = this.byDocKey.get(docKey)
    if (!entries || snapshot.hostRecovering) {
      return matches
    }
    for (const server of snapshot.servers) {
      const pending = entries.get(server.serverId)
      if (
        !pending ||
        (onlyServerId && server.serverId !== onlyServerId) ||
        !server.synced ||
        server.confirmedVersion !== snapshot.targetVersion ||
        (server.state !== 'ready' && server.state !== 'indexing')
      ) {
        continue
      }
      const entry = pending.find(
        (candidate) =>
          server.sessionKey === candidate.sessionKey &&
          server.precision === candidate.precision &&
          (candidate.precision !== 'legacy-batch' ||
            server.restartCount === candidate.restartCount) &&
          server.serviceGeneration === candidate.serviceGeneration &&
          server.documentStamp === candidate.documentStamp
      )
      if (entry) {
        entries.set(server.serverId, [entry])
        matches.set(server.serverId, entry)
      } else {
        this.deleteServerFromDocument(docKey, server.serverId)
      }
    }
    return matches
  }

  deleteDocument(docKey: string): void {
    this.byDocKey.delete(docKey)
  }

  deleteServerFromDocument(docKey: string, serverId: string): void {
    const perServer = this.byDocKey.get(docKey)
    if (!perServer) {
      return
    }
    perServer.delete(serverId)
    if (perServer.size === 0) {
      this.byDocKey.delete(docKey)
    }
  }

  clear(): void {
    this.byDocKey.clear()
  }
}
