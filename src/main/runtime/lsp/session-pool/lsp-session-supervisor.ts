import type * as Rpc from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { LspDiagnosticBackpressureController } from '../backpressure/lsp-diagnostic-backpressure'
import { LspDescriptorRegistry } from '../descriptor-registry/lsp-descriptor-registry'
import { createAbortError } from '../jsonrpc-framing/jsonrpc-channel-protocol'
import { LspHostProcessSpawner } from '../process-launch/lsp-host-process-spawner'
import { LspExternalDefinitionAllowanceStore } from './lsp-external-definition-allowance-store'
import { releaseClientLeasesAcrossPool } from './lsp-document-sync-dispatch'
import {
  admitPooledDocumentSync,
  awaitPooledDocumentSync,
  LspDocumentSyncWaiterHub
} from './lsp-document-sync-waiters'
import type { LspManagedSession } from './lsp-managed-session'
import { LspDocumentSyncQueue } from './lsp-session-document-tracker'
import type * as DynCaps from './lsp-session-dynamic-capabilities'
import { LspSessionEventBroadcaster } from './lsp-session-event-broadcaster'
import { LspSessionPool } from './lsp-session-pool'
import { buildSupervisorPoolSettings } from './lsp-session-pool-creation'
import { fanOutPoolRequests } from './lsp-session-pool-queries'
import {
  assertAllowedClientLspMethod,
  composeLspSessionKey,
  normalizeLspExecutionHostKey,
  type LspSessionSupervisorOptions,
  type LspWatchedFileChange,
  type LspWatchedFilesRegistrationEvent,
  type LspWorkspaceTrustEvaluator
} from './lsp-session-pool-types'

export type LspApplyWorkspaceEditHandler = DynCaps.LspApplyWorkspaceEditHandler
export type LspDiagnosticBackpressureTransform = DynCaps.LspDiagnosticBackpressureTransform
export type LspWorkspaceConfigurationProvider = DynCaps.LspWorkspaceConfigurationProvider
export {
  assertAllowedClientLspMethod,
  composeLspSessionKey,
  type LspSessionSupervisorOptions,
  type LspWatchedFileChange,
  type LspWatchedFilesRegistrationEvent,
  type LspWorkspaceTrustEvaluator
}

type WatchedChangeBatch = { executionHostId: string; changes: readonly LspWatchedFileChange[] }
type LspHostScopeFilter = { executionHostId?: string; workspaceRoot?: string }
type LspAllowanceVerifyParams = { token: string; executionHostId: string; filePath: string }
type LspHostScopedCall = {
  executionHostId?: string
  workspaceBoundary?: string
  clientId?: string
  signal?: AbortSignal
}

function toScopeFilter(p: {
  executionHostId?: string
  workspaceBoundary?: string
  worktree?: string
  folderPath?: string
}) {
  return {
    executionHostId: p.executionHostId ? normalizeLspExecutionHostKey(p.executionHostId) : null,
    workspaceRoot: p.workspaceBoundary ?? p.worktree ?? p.folderPath ?? null
  }
}

export class LspSessionSupervisor {
  readonly registry: LspDescriptorRegistry
  private readonly pool: LspSessionPool
  private readonly allowances: LspExternalDefinitionAllowanceStore
  private readonly broadcaster = new LspSessionEventBroadcaster()
  private readonly syncQueue = new LspDocumentSyncQueue()
  private readonly syncWaiters = new LspDocumentSyncWaiterHub()
  private readonly stoppingSessions = new Map<string, LspManagedSession>()

  private workspaceTrustEvaluator: LspWorkspaceTrustEvaluator | null = null
  private applyWorkspaceEditHandler: LspApplyWorkspaceEditHandler | null = null
  private diagnosticBackpressureTransform: LspDiagnosticBackpressureTransform | null = null
  private diagnosticBackpressureController: LspDiagnosticBackpressureController | null = null
  private workspaceConfigurationProvider: LspWorkspaceConfigurationProvider | null = null

  constructor(options: LspSessionSupervisorOptions = {}) {
    const now = options.now ?? (() => Date.now())
    this.registry = options.registry ?? new LspDescriptorRegistry()
    this.allowances = new LspExternalDefinitionAllowanceStore({
      ttlMs: options.externalDefinitionAllowanceTtlMs,
      now
    })
    this.pool = new LspSessionPool(
      buildSupervisorPoolSettings({
        options,
        registry: this.registry,
        spawner: options.spawner ?? new LspHostProcessSpawner(),
        now,
        hooks: {
          getWorkspaceTrustEvaluator: () => this.workspaceTrustEvaluator,
          getConfigurationProvider: () => this.workspaceConfigurationProvider,
          getApplyWorkspaceEditHandler: () => this.applyWorkspaceEditHandler,
          getDiagnosticBackpressureTransform: () => this.diagnosticBackpressureTransform,
          onBroadcastEvent: (session, event, opts) => {
            this.broadcaster.broadcastEvent(session, event, opts)
            if (event.type === 'sessionStatus' || event.type === 'capabilitiesChanged') {
              this.syncWaiters.notifyProgress()
            }
          },
          onWatchedFilesRegistration: (event) => this.broadcaster.broadcastWatchedFiles(event),
          onDocumentClosed: (sessionKey, uri) =>
            this.diagnosticBackpressureController?.flushDocument(sessionKey, uri),
          onSessionCrashed: (sessionKey) =>
            this.diagnosticBackpressureController?.discardSession(sessionKey),
          onSessionStopping: (session) => this.handleSessionStopping(session),
          onDocumentSyncProgress: () => this.syncWaiters.notifyProgress()
        }
      })
    )
  }

  hasWorkspaceTrustEvaluator(): boolean {
    return this.workspaceTrustEvaluator !== null
  }
  setWorkspaceTrustEvaluator(evaluator: LspWorkspaceTrustEvaluator | null): void {
    this.workspaceTrustEvaluator = evaluator
  }
  setApplyWorkspaceEditHandler(handler: LspApplyWorkspaceEditHandler | null): void {
    this.applyWorkspaceEditHandler = handler
  }
  getApplyWorkspaceEditHandler(): LspApplyWorkspaceEditHandler | null {
    return this.applyWorkspaceEditHandler
  }
  setDiagnosticBackpressureTransform(transform: LspDiagnosticBackpressureTransform | null): void {
    this.diagnosticBackpressureTransform = transform
    if (!transform) {
      this.diagnosticBackpressureController = null
    }
  }
  setDiagnosticBackpressureController(
    controller: LspDiagnosticBackpressureController | null
  ): void {
    this.diagnosticBackpressureController = controller
    this.diagnosticBackpressureTransform = controller ? controller.createTransform() : null
  }
  setWorkspaceConfigurationProvider(provider: LspWorkspaceConfigurationProvider | null): void {
    this.workspaceConfigurationProvider = provider
  }

  hasOpenRealDocument(sessionKey: string, documentUri: string): boolean {
    return Boolean(this.pool.getSession(sessionKey)?.hasOpenDocument(documentUri, false))
  }
  emitDeferredSessionEvent(sessionKey: string, event: Rpc.LspServerPushEvent): void {
    const isStopping = this.stoppingSessions.has(sessionKey)
    const session = this.pool.getSession(sessionKey) ?? this.stoppingSessions.get(sessionKey)
    if (session && (session.lifecycleState !== 'stopped' || isStopping)) {
      this.broadcaster.broadcastEvent(session, event, { skipRetention: isStopping })
    }
  }
  getReconnectSnapshotEvents(filter?: LspHostScopeFilter): Rpc.LspServerPushEvent[] {
    return this.broadcaster.collectReconnectSnapshotEvents(this.pool.values(), filter, (sk, uri) =>
      Boolean(this.diagnosticBackpressureController?.hasPendingDiagnostic(sk, uri))
    )
  }
  reconcileWorkspaceTrust(filter?: LspHostScopeFilter): Promise<Rpc.LspSessionStatusSnapshot[]> {
    return this.pool.reconcileWorkspaceTrust({
      executionHostId: filter?.executionHostId
        ? normalizeLspExecutionHostKey(filter.executionHostId)
        : null,
      workspaceRoot: filter?.workspaceRoot ?? null
    })
  }

  onWatchedFilesRegistrationChanged = (cb: (e: LspWatchedFilesRegistrationEvent) => void) =>
    this.broadcaster.onWatchedFilesRegistrationChanged(cb)
  onDispose = (cb: () => Promise<void> | void) => this.broadcaster.onDispose(cb)
  subscribeEvents = (cb: (e: Rpc.LspServerPushEvent) => void, filter?: LspHostScopeFilter) =>
    this.broadcaster.subscribeEvents(cb, filter)
  verifyExternalDefinitionAllowance(p: LspAllowanceVerifyParams): boolean {
    return this.allowances.verify({
      token: p.token,
      executionHostId: normalizeLspExecutionHostKey(p.executionHostId),
      filePath: p.filePath
    })
  }

  async ensureSession(
    p: Rpc.LspEnsureSessionParams & LspHostScopedCall
  ): Promise<Rpc.LspEnsureSessionResult> {
    const resolved = await this.pool.resolveSessions(p, { createIfMissing: true, signal: p.signal })
    return { sessions: resolved.map((session) => session.snapshot()) }
  }

  admitDocumentSync(params: Rpc.LspSyncDocumentParams & LspHostScopedCall): Promise<{
    complete: () => Promise<Rpc.LspSyncDocumentResult>
  }> {
    return admitPooledDocumentSync({
      pool: this.pool,
      syncQueue: this.syncQueue,
      syncWaiters: this.syncWaiters,
      params
    })
  }

  issueDocumentSyncAwaitSeq(): number {
    return this.syncWaiters.issueArrivalSeq()
  }

  awaitDocumentSync(
    params: Rpc.LspSyncDocumentParams & LspHostScopedCall & { arrivalSeq?: number }
  ): Promise<Rpc.LspSyncDocumentResult> {
    return awaitPooledDocumentSync(this.pool, this.syncWaiters, params)
  }

  syncDocument(
    params: Rpc.LspSyncDocumentParams & LspHostScopedCall
  ): Promise<Rpc.LspSyncDocumentResult> {
    return this.admitDocumentSync(params).then((admitted) => admitted.complete())
  }

  releaseClientLeases(clientId: string): Promise<void> {
    this.syncWaiters.retireWaitersForClient(clientId)
    return releaseClientLeasesAcrossPool(this.pool, this.syncQueue, clientId)
  }

  async request(params: Rpc.LspRequestParams & LspHostScopedCall): Promise<Rpc.LspRequestResult> {
    assertAllowedClientLspMethod(params.method)
    const sessions = await this.pool.resolveSessions(params, {
      createIfMissing: true,
      serverId: params.serverId,
      signal: params.signal
    })
    const responses = await fanOutPoolRequests({
      sessions,
      method: params.method,
      lspParams: params.lspParams,
      documentUri: params.documentUri,
      expectedServerStamps: params.expectedServerStamps,
      languageId: params.languageId,
      explicitServerId: Boolean(params.serverId),
      executionHostId: normalizeLspExecutionHostKey(params.executionHostId),
      workspaceBoundary: params.workspaceBoundary ?? params.worktree ?? params.folderPath,
      signal: params.signal,
      timeoutMs: params.timeoutMs,
      allowances: this.allowances
    })
    return { responses }
  }

  async notify(params: Rpc.LspNotifyParams & LspHostScopedCall): Promise<Rpc.LspNotifyResult> {
    assertAllowedClientLspMethod(params.method)
    const sessions = await this.pool.resolveSessions(params, {
      createIfMissing: true,
      serverId: params.serverId,
      signal: params.signal
    })
    const settled = await Promise.allSettled(
      sessions.map((s) => s.sendNotification(params.method, params.lspParams, params.signal))
    )
    if (params.signal?.aborted) {
      throw createAbortError(params.signal.reason)
    }
    return {
      deliveredSessions: sessions
        .filter((_, idx) => settled[idx].status === 'fulfilled')
        .map((s) => s.sessionKey)
    }
  }

  async applyWorkspaceEdit(
    params: Rpc.LspApplyWorkspaceEditParams & LspHostScopedCall
  ): Promise<Rpc.LspApplyWorkspaceEditResult> {
    if (!this.applyWorkspaceEditHandler) {
      throw new Error('LSP workspace edit applier is not configured on this runtime')
    }
    return this.applyWorkspaceEditHandler({
      ...params,
      workspaceBoundary: params.workspaceBoundary ?? params.worktree ?? params.folderPath,
      executionHostId: normalizeLspExecutionHostKey(params.executionHostId)
    })
  }

  async restartSession(
    p: Rpc.LspRestartSessionParams & LspHostScopedCall
  ): Promise<Rpc.LspRestartSessionResult> {
    const restartedSessions = await this.pool.restartMatching(
      { ...toScopeFilter(p), sessionKey: p.sessionKey, serverId: p.serverId },
      p.signal
    )
    return { restartedSessions }
  }

  async statusList(
    p: Rpc.LspStatusListParams & LspHostScopedCall
  ): Promise<Rpc.LspStatusListResult> {
    return {
      sessions: this.pool.listMatchingSnapshots({ ...toScopeFilter(p), filePath: p.filePath })
    }
  }

  deliverWatchedFileChanges(p: WatchedChangeBatch): Promise<number> {
    return this.pool.deliverWatchedFileChanges(p.executionHostId, p.changes)
  }
  notifyWatchedFilesChanged(p: WatchedChangeBatch): Promise<number> {
    return this.pool.deliverWatchedFileChanges(p.executionHostId, p.changes)
  }

  async dispose(): Promise<void> {
    this.allowances.clear()
    this.syncWaiters.dispose()
    this.diagnosticBackpressureController?.dispose()
    this.diagnosticBackpressureController = null
    this.diagnosticBackpressureTransform = null
    await this.broadcaster.runDisposeHooks()
    await this.pool.dispose()
    this.broadcaster.clear()
  }

  private handleSessionStopping(session: LspManagedSession): void {
    this.stoppingSessions.set(session.sessionKey, session)
    try {
      this.diagnosticBackpressureController?.flushSession(session.sessionKey)
    } finally {
      this.stoppingSessions.delete(session.sessionKey)
    }
    this.broadcaster.clearSessionDiagnostics(session.sessionKey)
  }
}
