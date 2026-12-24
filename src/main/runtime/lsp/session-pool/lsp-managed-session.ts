import type { LspServerDescriptor } from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import type * as Rpc from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { ContentLengthJsonRpcChannel } from '../jsonrpc-framing/content-length-jsonrpc-channel'
import type * as Spawner from '../process-launch/lsp-host-process-spawner'
import { hostPathToFileUri } from '../process-launch/wsl-lsp-uri-translator'
import {
  buildManagedSyncAndCloseHooks,
  ensureManagedLspSessionReady,
  runManagedLspProcessCycle
} from './lsp-managed-session-startup'
import { LspSessionDocumentTracker } from './lsp-session-document-tracker'
import { LspSessionCapabilityState } from './lsp-session-dynamic-capabilities'
import type { LspManagedSessionConfig } from './lsp-session-pool-types'
import * as Conn from './lsp-session-process-connection'
import * as Shutdown from './lsp-session-process-shutdown'

export type { LspManagedSessionConfig }

let nextGlobalLspServiceGeneration = 0

export class LspManagedSession {
  readonly sessionKey: string
  readonly executionHostId: string
  readonly projectRoot: string
  readonly workspaceBoundary?: string
  readonly untrustedSubpaths: Set<string>
  readonly projectRootUri: string
  readonly descriptor: LspServerDescriptor
  readonly trustedWorkspace: boolean

  private readonly timers = new Shutdown.LspSessionOneShotTimers()
  private readonly documents = new LspSessionDocumentTracker()
  readonly caps: LspSessionCapabilityState
  private readonly crashes: Shutdown.LspSessionCrashPolicy
  private state: Rpc.LspSessionLifecycleState = 'starting'
  private errorMessage: string | null = null
  private proc: Spawner.SpawnedLspServerProcess | null = null
  private channel: ContentLengthJsonRpcChannel | null = null
  private cycleAbort: AbortController | null = null
  private readyPromise: Promise<void> | null = null
  private stopping = false
  private disposed = false
  private generation = 0
  private lastActivityAt: number

  constructor(private readonly config: LspManagedSessionConfig) {
    this.sessionKey = config.sessionKey
    this.executionHostId = config.executionHostId
    this.projectRoot = config.projectRoot
    this.workspaceBoundary = config.workspaceBoundary
    this.descriptor = config.descriptor
    this.trustedWorkspace = config.trustedWorkspace
    this.untrustedSubpaths = new Set(config.untrustedSubpaths)
    this.projectRootUri = hostPathToFileUri(config.projectRoot)
    this.lastActivityAt = config.now()
    this.caps = new LspSessionCapabilityState(config.descriptor.watchedFileGlobs)
    this.crashes = Shutdown.LspSessionCrashPolicy.fromConfig(config)
  }

  get lifecycleState(): Rpc.LspSessionLifecycleState {
    return this.state
  }
  get currentServiceGeneration(): number {
    return this.generation
  }
  isLive(): boolean {
    return Boolean(this.channel && (this.state === 'ready' || this.state === 'indexing'))
  }
  get lastActiveTimestamp(): number {
    return this.lastActivityAt
  }
  get realOpenDocumentCount(): number {
    return this.documents.realDocumentCount
  }
  get currentWatchedGlobs(): readonly string[] {
    return this.caps.watchedGlobs
  }
  get currentWatchedSpecs() {
    return this.caps.watchedSpecs
  }
  hasOpenDocument(documentUri: string, includeShadow: boolean = true): boolean {
    return this.documents.hasOpenDocument(documentUri, includeShadow)
  }
  matchesExpectedDocumentStamp(uri: string, expectedGen: number, expectedStamp: string): boolean {
    return this.documents.matchesExpectedStamp({
      documentUri: uri,
      currentGeneration: this.generation,
      isLive: this.isLive(),
      expectedGeneration: expectedGen,
      expectedStamp
    })
  }
  getClientDocumentSyncReceipt(
    documentUri: string,
    clientId: string | undefined,
    includeSessionSnapshot: boolean = true
  ): Rpc.LspServerDocumentSyncReceipt {
    const verdict = this.documents.evaluateClientSync(
      documentUri,
      clientId,
      this.generation,
      this.isLive()
    )
    return Shutdown.buildLspClientDocumentSyncReceipt({
      sessionKey: this.sessionKey,
      serverId: this.descriptor.id,
      serviceGeneration: this.generation,
      state: this.state,
      verdict,
      snapshot: includeSessionSnapshot ? this.snapshot() : undefined
    })
  }
  listDocumentLeaseTargetsForClient(clientIdOrPrefix: string) {
    return this.documents.listDocumentLeaseTargetsForClient(clientIdOrPrefix)
  }
  getOpenDocuments(): readonly { documentUri: string; filePath: string }[] {
    return this.documents.getOpenDocuments()
  }
  exportOpenDocuments(): Rpc.LspSyncDocumentParams[] {
    return this.documents.exportOpenDocuments()
  }
  seedOpenDocuments(items: readonly Rpc.LspSyncDocumentParams[]): void {
    if (items.length > 0) {
      this.timers.clearIdle()
      this.documents.seedOpenDocuments(items)
    }
  }

  snapshot(): Rpc.LspSessionStatusSnapshot {
    return Shutdown.buildLspSessionStatusSnapshot({
      sessionKey: this.sessionKey,
      descriptor: this.descriptor,
      state: this.state,
      projectRoot: this.projectRoot,
      executionHostId: this.executionHostId,
      caps: this.caps,
      errorMessage: this.errorMessage,
      restartCount: this.crashes.restartCount,
      serviceGeneration: this.generation,
      trustedWorkspace: this.trustedWorkspace
    })
  }
  ensureReady(signal?: AbortSignal): Promise<void> {
    return ensureManagedLspSessionReady({
      sessionKey: this.sessionKey,
      disposed: this.disposed,
      state: this.state,
      errorMessage: this.errorMessage,
      readyPromise: this.readyPromise,
      startCycle: () => this.startProcessCycle(),
      setReadyPromise: (p) => {
        this.readyPromise = p
      },
      signal
    })
  }
  private closeDispatchHooks() {
    return buildManagedSyncAndCloseHooks({
      sessionKey: this.sessionKey,
      config: this.config,
      isLive: () => this.isLive(),
      currentGeneration: () => this.generation,
      getChannel: () => this.channel,
      getProc: () => this.proc,
      isActiveSession: () => !this.stopping && !this.disposed,
      armIdleTimer: () => this.armIdleTimer()
    })
  }
  syncDocument(sync: Rpc.LspSyncDocumentParams, signal?: AbortSignal, clientId?: string) {
    this.lastActivityAt = this.config.now()
    return this.documents.syncAndDispatch({
      sync,
      clientId,
      signal,
      ensureReady: (sig) => this.ensureReady(sig),
      onActiveChange: () => this.timers.clearIdle(),
      ...this.closeDispatchHooks()
    })
  }
  releaseClientDocumentLease(documentUri: string, clientId: string): void {
    this.documents.dispatchClose(documentUri, clientId, this.closeDispatchHooks())
  }

  async sendRequest(
    method: string,
    lspParams: unknown,
    options?: { signal?: AbortSignal; timeoutMs?: number }
  ): Promise<unknown> {
    this.lastActivityAt = this.config.now()
    await this.ensureReady(options?.signal)
    return Conn.sendTranslatedChannelRequest({
      channel: this.channel,
      proc: this.proc,
      sessionKey: this.sessionKey,
      method,
      lspParams,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs ?? this.config.defaultRequestTimeoutMs
    })
  }

  async sendNotification(method: string, lspParams: unknown, signal?: AbortSignal): Promise<void> {
    this.lastActivityAt = this.config.now()
    await this.ensureReady(signal)
    Conn.sendTranslatedChannelNotification(this.channel, this.proc, method, lspParams)
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error(`LSP session "${this.sessionKey}" is disposed`)
    }
  }
  async restartManual(signal?: AbortSignal): Promise<Rpc.LspSessionStatusSnapshot> {
    this.assertNotDisposed()
    this.config.onSessionStopping?.(this)
    this.timers.clearAll(new Error('LSP session restarting'))
    this.crashes.reset()
    this.errorMessage = null
    await this.shutdownCurrentProcess()
    this.assertNotDisposed()
    Object.assign(this, { stopping: false, state: 'starting', readyPromise: null })
    await this.ensureReady(signal)
    return this.snapshot()
  }
  async stop(): Promise<void> {
    if (!this.disposed) {
      this.disposed = true
      this.config.onSessionStopping?.(this)
      this.timers.clearAll(new Error('LSP session stopped'))
      await this.shutdownCurrentProcess()
      this.setState('stopped', null)
    }
  }
  private startProcessCycle(): Promise<void> {
    const gen = ++nextGlobalLspServiceGeneration
    const abort = new AbortController()
    Object.assign(this, { generation: gen, stopping: false, cycleAbort: abort })
    return runManagedLspProcessCycle({
      gen,
      sessionKey: this.sessionKey,
      config: this.config,
      projectRootUri: this.projectRootUri,
      signal: abort.signal,
      caps: this.caps,
      documents: this.documents,
      getState: () => this.state,
      isCurrentActiveCycle: () => gen === this.generation && !this.disposed && !this.stopping,
      setState: (next, msg) => this.setState(next, msg),
      emitStatus: () =>
        this.config.onEmitEvent({ type: 'sessionStatus', session: this.snapshot() }),
      onProcessExited: (exit) => this.onConnectionExited(gen, exit),
      onConnected: (c) => {
        this.proc = c.proc
        this.channel = c.channel
        this.setState(c.initialState, null)
        if (this.documents.totalCount === 0) {
          this.armIdleTimer()
        }
      },
      onRecoverFailure: (error) => this.recoverFromFailure(error)
    })
  }
  private recoverFromFailure(error: unknown): Promise<void> {
    return this.crashes.handleCycleFailure(error, {
      timers: this.timers,
      isStopped: () => this.disposed || this.stopping,
      onDegraded: (detail) => this.setState('degraded', detail),
      onExhausted: (detail) => ((this.readyPromise = null), this.setState('error', detail)),
      retryStart: () => this.startProcessCycle()
    })
  }

  private onConnectionExited(gen: number, exit: Spawner.SpawnedLspProcessExit): void {
    if (gen !== this.generation || this.stopping || this.disposed) {
      return
    }
    this.config.onSessionCrashed?.(this.sessionKey)
    this.channel?.dispose(new Error('LSP server process exited unexpectedly'))
    Object.assign(this, { channel: null, proc: null })
    const recovery = this.recoverFromFailure(
      new Error(Shutdown.formatUnexpectedLspExitDetail(exit))
    )
    recovery.then(undefined, () => {})
    this.readyPromise = recovery
  }

  private async shutdownCurrentProcess(): Promise<void> {
    this.cycleAbort?.abort()
    const { channel, proc } = this
    Object.assign(this, { stopping: true, cycleAbort: null, channel: null, proc: null })
    await Shutdown.gracefullyShutdownLspProcess({
      channel,
      proc,
      shutdownTimeoutMs: this.config.shutdownTimeoutMs,
      killFallbackMs: this.config.killFallbackMs
    })
  }
  private armIdleTimer(): void {
    this.timers.armIdle(this.config.idleShutdownMs, () => {
      if (!this.disposed && !this.stopping && this.documents.totalCount === 0) {
        this.config.onIdleExpired(this)
      }
    })
  }
  private setState(next: Rpc.LspSessionLifecycleState, errorMessage: string | null): void {
    Object.assign(this, { state: next, errorMessage })
    this.config.onEmitEvent({ type: 'sessionStatus', session: this.snapshot() })
  }
}
