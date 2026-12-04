import type {
  LspApplyWorkspaceEditParams,
  LspApplyWorkspaceEditResult,
  LspEnsureSessionParams,
  LspEnsureSessionResult,
  LspNotifyParams,
  LspNotifyResult,
  LspRequestParams,
  LspRequestResult,
  LspRestartSessionParams,
  LspRestartSessionResult,
  LspServerPushEvent,
  LspStatusListParams,
  LspStatusListResult,
  LspSyncDocumentParams,
  LspSyncDocumentResult
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { LspDescriptorRegistry } from '../descriptor-registry/lsp-descriptor-registry'
import { createAbortError } from '../jsonrpc-framing/jsonrpc-channel-protocol'
import { LspHostProcessSpawner } from '../process-launch/lsp-host-process-spawner'
import { LspExternalDefinitionAllowanceStore } from './lsp-external-definition-allowance-store'
import { LspDocumentSyncQueue } from './lsp-session-document-tracker'
import type {
  LspApplyWorkspaceEditHandler,
  LspDiagnosticBackpressureTransform,
  LspWorkspaceConfigurationProvider
} from './lsp-session-dynamic-capabilities'
import { LspSessionEventBroadcaster } from './lsp-session-event-broadcaster'
import { LspSessionPool } from './lsp-session-pool'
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

export {
  assertAllowedClientLspMethod,
  composeLspSessionKey,
  type LspApplyWorkspaceEditHandler,
  type LspDiagnosticBackpressureTransform,
  type LspSessionSupervisorOptions,
  type LspWatchedFileChange,
  type LspWatchedFilesRegistrationEvent,
  type LspWorkspaceConfigurationProvider,
  type LspWorkspaceTrustEvaluator
}

type LspHostScopedCall = {
  executionHostId?: string
  workspaceBoundary?: string
  signal?: AbortSignal
}

export class LspSessionSupervisor {
  readonly registry: LspDescriptorRegistry
  private readonly pool: LspSessionPool
  private readonly allowances: LspExternalDefinitionAllowanceStore
  private readonly broadcaster = new LspSessionEventBroadcaster()
  private readonly syncQueue = new LspDocumentSyncQueue()

  private workspaceTrustEvaluator: LspWorkspaceTrustEvaluator | null = null
  private applyWorkspaceEditHandler: LspApplyWorkspaceEditHandler | null = null
  private diagnosticBackpressureTransform: LspDiagnosticBackpressureTransform | null = null
  private workspaceConfigurationProvider: LspWorkspaceConfigurationProvider | null = null

  constructor(options: LspSessionSupervisorOptions = {}) {
    const now = options.now ?? (() => Date.now())
    this.registry = options.registry ?? new LspDescriptorRegistry()
    this.allowances = new LspExternalDefinitionAllowanceStore({
      ttlMs: options.externalDefinitionAllowanceTtlMs,
      now
    })
    this.pool = new LspSessionPool({
      registry: this.registry,
      spawner: options.spawner ?? new LspHostProcessSpawner(),
      probeFs: options.probeFs,
      maxConcurrentHeavyweightSessions: options.maxConcurrentHeavyweightSessions ?? 4,
      idleShutdownMs: options.idleShutdownMs ?? 180_000,
      initializeTimeoutMs: options.initializeTimeoutMs ?? 30_000,
      defaultRequestTimeoutMs: options.defaultRequestTimeoutMs ?? 30_000,
      shutdownTimeoutMs: options.shutdownTimeoutMs ?? 3_000,
      killFallbackMs: options.killFallbackMs ?? 3_000,
      maxCrashRestarts: options.maxCrashRestarts ?? 4,
      crashWindowMs: options.crashWindowMs ?? 120_000,
      restartBaseDelayMs: options.restartBaseDelayMs ?? 250,
      now,
      hooks: {
        getWorkspaceTrustEvaluator: () => this.workspaceTrustEvaluator,
        getConfigurationProvider: () => this.workspaceConfigurationProvider,
        getApplyWorkspaceEditHandler: () => this.applyWorkspaceEditHandler,
        getDiagnosticBackpressureTransform: () => this.diagnosticBackpressureTransform,
        onBroadcastEvent: (session, event) => this.broadcaster.broadcastEvent(session, event),
        onWatchedFilesRegistration: (event) => this.broadcaster.broadcastWatchedFiles(event)
      }
    })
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
  }
  setWorkspaceConfigurationProvider(provider: LspWorkspaceConfigurationProvider | null): void {
    this.workspaceConfigurationProvider = provider
  }
  onWatchedFilesRegistrationChanged(
    listener: (event: LspWatchedFilesRegistrationEvent) => void
  ): () => void {
    return this.broadcaster.onWatchedFilesRegistrationChanged(listener)
  }
  onDispose(listener: () => Promise<void> | void): () => void {
    return this.broadcaster.onDispose(listener)
  }
  subscribeEvents(
    listener: (event: LspServerPushEvent) => void,
    filter?: { executionHostId?: string; workspaceRoot?: string }
  ): () => void {
    return this.broadcaster.subscribeEvents(listener, filter)
  }
  verifyExternalDefinitionAllowance(params: {
    token: string
    executionHostId: string
    filePath: string
  }): boolean {
    return this.allowances.verify({
      token: params.token,
      executionHostId: normalizeLspExecutionHostKey(params.executionHostId),
      filePath: params.filePath
    })
  }

  async ensureSession(
    params: LspEnsureSessionParams & LspHostScopedCall
  ): Promise<LspEnsureSessionResult> {
    const resolved = await this.pool.resolveSessions(params, {
      createIfMissing: true,
      signal: params.signal
    })
    return { sessions: resolved.map((session) => session.snapshot()) }
  }

  syncDocument(params: LspSyncDocumentParams & LspHostScopedCall): Promise<LspSyncDocumentResult> {
    const queueKey = `${normalizeLspExecutionHostKey(params.executionHostId)}\0${params.documentUri}`
    return this.syncQueue.enqueue(queueKey, async () => {
      const createIfMissing = params.syncKind === 'open' || params.syncKind === 'change'
      const sessions = await this.pool.resolveSessions(params, {
        createIfMissing,
        waitForExistingReady: false,
        signal: params.signal
      })
      const settled = await Promise.allSettled(
        sessions.map((session) => session.syncDocument(params, params.signal))
      )
      if (params.signal?.aborted) {
        throw createAbortError(params.signal.reason)
      }
      const syncedSessions: string[] = []
      settled.forEach((outcome, idx) => {
        if (outcome.status === 'fulfilled') {
          syncedSessions.push(sessions[idx].sessionKey)
        }
      })
      return { syncedSessions }
    })
  }

  async request(params: LspRequestParams & LspHostScopedCall): Promise<LspRequestResult> {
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
      executionHostId: normalizeLspExecutionHostKey(params.executionHostId),
      workspaceBoundary: params.workspaceBoundary ?? params.worktree ?? params.folderPath,
      signal: params.signal,
      timeoutMs: params.timeoutMs,
      allowances: this.allowances
    })
    return { responses }
  }

  async notify(params: LspNotifyParams & LspHostScopedCall): Promise<LspNotifyResult> {
    assertAllowedClientLspMethod(params.method)
    const sessions = await this.pool.resolveSessions(params, {
      createIfMissing: true,
      serverId: params.serverId,
      signal: params.signal
    })
    const settled = await Promise.allSettled(
      sessions.map((session) =>
        session.sendNotification(params.method, params.lspParams, params.signal)
      )
    )
    if (params.signal?.aborted) {
      throw createAbortError(params.signal.reason)
    }
    const deliveredSessions: string[] = []
    settled.forEach((outcome, idx) => {
      if (outcome.status === 'fulfilled') {
        deliveredSessions.push(sessions[idx].sessionKey)
      }
    })
    return { deliveredSessions }
  }

  async applyWorkspaceEdit(
    params: LspApplyWorkspaceEditParams & { executionHostId?: string; workspaceBoundary?: string }
  ): Promise<LspApplyWorkspaceEditResult> {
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
    params: LspRestartSessionParams & LspHostScopedCall
  ): Promise<LspRestartSessionResult> {
    const restartedSessions = await this.pool.restartMatching(
      {
        executionHostId: params.executionHostId
          ? normalizeLspExecutionHostKey(params.executionHostId)
          : null,
        workspaceRoot: params.workspaceBoundary ?? params.worktree ?? params.folderPath ?? null,
        sessionKey: params.sessionKey,
        serverId: params.serverId
      },
      params.signal
    )
    return { restartedSessions }
  }

  async statusList(
    params: LspStatusListParams & { executionHostId?: string; workspaceBoundary?: string }
  ): Promise<LspStatusListResult> {
    return {
      sessions: this.pool.listMatchingSnapshots({
        executionHostId: params.executionHostId
          ? normalizeLspExecutionHostKey(params.executionHostId)
          : null,
        workspaceRoot: params.workspaceBoundary ?? params.worktree ?? params.folderPath ?? null,
        filePath: params.filePath
      })
    }
  }

  deliverWatchedFileChanges(params: {
    executionHostId: string
    changes: readonly LspWatchedFileChange[]
  }): Promise<number> {
    return this.pool.deliverWatchedFileChanges(params.executionHostId, params.changes)
  }
  notifyWatchedFilesChanged(params: {
    executionHostId: string
    changes: readonly LspWatchedFileChange[]
  }): Promise<number> {
    return this.deliverWatchedFileChanges(params)
  }
  async dispose(): Promise<void> {
    this.allowances.clear()
    await this.broadcaster.runDisposeHooks()
    await this.pool.dispose()
    this.broadcaster.clear()
  }
}
