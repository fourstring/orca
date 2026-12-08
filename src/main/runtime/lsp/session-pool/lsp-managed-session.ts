import type { LspServerDescriptor } from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import type * as Rpc from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { ContentLengthJsonRpcChannel } from '../jsonrpc-framing/content-length-jsonrpc-channel'
import { createAbortError } from '../jsonrpc-framing/jsonrpc-channel-protocol'
import type * as Spawner from '../process-launch/lsp-host-process-spawner'
import { hostPathToFileUri } from '../process-launch/wsl-lsp-uri-translator'
import { LspSessionDocumentTracker } from './lsp-session-document-tracker'
import { LspSessionCapabilityState } from './lsp-session-dynamic-capabilities'
import { awaitWithAbort, type LspManagedSessionConfig } from './lsp-session-pool-types'
import * as Conn from './lsp-session-process-connection'
import * as Shutdown from './lsp-session-process-shutdown'

export type { LspManagedSessionConfig }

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
  private readonly caps: LspSessionCapabilityState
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
    this.untrustedSubpaths = new Set(config.untrustedSubpaths)
    this.projectRootUri = hostPathToFileUri(config.projectRoot)
    this.descriptor = config.descriptor
    this.trustedWorkspace = config.trustedWorkspace
    this.lastActivityAt = config.now()
    this.caps = new LspSessionCapabilityState(config.descriptor.watchedFileGlobs)
    this.crashes = Shutdown.LspSessionCrashPolicy.fromConfig(config)
  }

  get lifecycleState(): Rpc.LspSessionLifecycleState {
    return this.state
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
      trustedWorkspace: this.trustedWorkspace
    })
  }

  ensureReady(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal.reason))
    }
    if (this.disposed) {
      return Promise.reject(new Error(`LSP session "${this.sessionKey}" is disposed`))
    }
    if (this.state === 'error') {
      return Promise.reject(new Error(this.errorMessage ?? 'LSP session is in error state'))
    }
    if (!this.readyPromise) {
      const cycle = this.startProcessCycle()
      cycle.then(undefined, () => {})
      this.readyPromise = cycle
    }
    return awaitWithAbort(this.readyPromise, signal)
  }
  private closeDispatchHooks() {
    return {
      isLive: () => Boolean(this.channel && (this.state === 'ready' || this.state === 'indexing')),
      send: (m: string, p: unknown) =>
        Conn.sendTranslatedChannelNotification(this.channel, this.proc, m, p),
      onDocumentClosed: (uri: string) => this.config.onDocumentClosed?.(this.sessionKey, uri),
      onAllClosed: () => !this.stopping && !this.disposed && this.armIdleTimer()
    }
  }
  syncDocument(sync: Rpc.LspSyncDocumentParams, signal?: AbortSignal, clientId?: string) {
    this.lastActivityAt = this.config.now()
    return this.documents.syncAndDispatch({
      sync,
      clientId,
      signal,
      ensureReady: (sig) => this.ensureReady(sig),
      currentGeneration: () => this.generation,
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
    this.stopping = false
    this.state = 'starting'
    this.readyPromise = null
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
  private async startProcessCycle(): Promise<void> {
    const gen = ++this.generation
    this.stopping = false
    this.caps.resetForCycle()
    this.cycleAbort = new AbortController()
    this.setState('starting', null)
    try {
      const connected = await Conn.launchAndInitializeLspConnection({
        config: this.config,
        projectRootUri: this.projectRootUri,
        signal: this.cycleAbort.signal,
        activeProgressTokens: this.caps.activeProgressTokens,
        registeredCapabilitiesById: this.caps.registeredCapabilitiesById,
        isCancelled: () => gen !== this.generation || this.disposed || this.stopping,
        isDocumentShadow: (uri) => this.documents.isShadow(uri),
        getOpenDocuments: this.config.getOpenDocuments ?? (() => this.documents.getOpenDocuments()),
        onCapabilitiesUpdated: (dyn, globs, specs) => {
          this.caps.applyDynamicUpdate(dyn, globs, specs, this.config)
          this.emitStatus()
        },
        onProgressUpdated: () => {
          const next = this.caps.reconcileProgressLifecycle(this.state)
          if (next) {
            this.setState(next, null)
          } else {
            this.emitStatus()
          }
        },
        onServerFailureMessage: (severity, msg) => {
          if (gen === this.generation && !this.stopping && !this.disposed) {
            this.caps.activeProgressTokens.clear()
            this.setState(severity, msg)
          }
        },
        onProcessExited: (exit) => this.onConnectionExited(gen, exit)
      })
      if (!connected) {
        throw new Error(`LSP session "${this.sessionKey}" stopped during startup`)
      }
      this.proc = connected.proc
      this.channel = connected.channel
      this.caps.capabilities = connected.capabilities
      this.caps.setActiveToolchain(connected.activeToolchainPath, connected.activeToolchainLabel)
      this.setState(this.caps.activeProgressTokens.size > 0 ? 'indexing' : 'ready', null)
      this.documents.replayAllOpen(gen, (m, p) =>
        Conn.sendTranslatedChannelNotification(this.channel, this.proc, m, p)
      )
      if (this.documents.totalCount === 0) {
        this.armIdleTimer()
      }
    } catch (error) {
      if (gen !== this.generation || this.stopping || this.disposed) {
        throw error
      }
      await this.recoverFromFailure(error)
    }
  }
  private recoverFromFailure(error: unknown): Promise<void> {
    return this.crashes.handleCycleFailure(error, {
      timers: this.timers,
      isStopped: () => this.disposed || this.stopping,
      onDegraded: (detail) => this.setState('degraded', detail),
      onExhausted: (detail) => {
        this.readyPromise = null
        this.setState('error', detail)
      },
      retryStart: () => this.startProcessCycle()
    })
  }

  private onConnectionExited(gen: number, exit: Spawner.SpawnedLspProcessExit): void {
    if (gen !== this.generation || this.stopping || this.disposed) {
      return
    }
    this.config.onSessionCrashed?.(this.sessionKey)
    this.channel?.dispose(new Error('LSP server process exited unexpectedly'))
    this.channel = null
    this.proc = null
    const recovery = this.recoverFromFailure(
      new Error(Shutdown.formatUnexpectedLspExitDetail(exit))
    )
    recovery.then(undefined, () => {})
    this.readyPromise = recovery
  }

  private async shutdownCurrentProcess(): Promise<void> {
    this.stopping = true
    this.cycleAbort?.abort()
    this.cycleAbort = null
    const { channel, proc } = this
    this.channel = null
    this.proc = null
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
    this.state = next
    this.errorMessage = errorMessage
    this.emitStatus()
  }
  private emitStatus(): void {
    this.config.onEmitEvent({ type: 'sessionStatus', session: this.snapshot() })
  }
}
