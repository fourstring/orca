import type { LspServerDescriptor } from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import type {
  LspServerDocumentSyncReceipt,
  LspSessionLifecycleState,
  LspSessionStatusSnapshot,
  LspWorkDoneProgressPayload
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { ContentLengthJsonRpcChannel } from '../jsonrpc-framing/content-length-jsonrpc-channel'
import type { SpawnedLspServerProcess } from '../process-launch/lsp-host-process-spawner'
import type { LspSessionCapabilityState } from './lsp-session-dynamic-capabilities'

export class LspSpawnFailureError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined)
    this.name = 'LspSpawnFailureError'
  }
}

export function formatUnexpectedLspExitDetail(exit: {
  code: number | null
  signal: NodeJS.Signals | null
  stderrTail: string
}): string {
  const tail = exit.stderrTail.trim()
  return `LSP server exited unexpectedly (code=${String(exit.code)}, signal=${String(exit.signal)})${tail ? `: ${tail}` : ''}`
}

export async function gracefullyShutdownLspProcess(params: {
  channel: ContentLengthJsonRpcChannel | null
  proc: SpawnedLspServerProcess | null
  shutdownTimeoutMs: number
  killFallbackMs: number
}): Promise<void> {
  const { channel, proc, shutdownTimeoutMs, killFallbackMs } = params
  if (!proc) {
    channel?.dispose()
    return
  }

  if (channel) {
    await channel
      .sendRequest('shutdown', undefined, { timeoutMs: shutdownTimeoutMs })
      .catch(() => undefined)
    channel.sendNotification('exit')
  }

  let killTimer: ReturnType<typeof setTimeout> | undefined
  const killFallback = new Promise<'killed'>((resolve) => {
    killTimer = setTimeout(() => {
      void proc.kill().finally(() => resolve('killed'))
    }, killFallbackMs)
    killTimer.unref?.()
  })

  await Promise.race([proc.exited, killFallback])
  if (killTimer !== undefined) {
    clearTimeout(killTimer)
  }
  channel?.dispose()
}

export class LspSessionCrashPolicy {
  private count = 0
  private readonly timestamps: number[] = []

  constructor(
    private readonly maxCrashRestarts: number,
    private readonly crashWindowMs: number,
    private readonly restartBaseDelayMs: number,
    private readonly now: () => number
  ) {}

  static fromConfig(config: {
    maxCrashRestarts: number
    crashWindowMs: number
    restartBaseDelayMs: number
    now: () => number
  }): LspSessionCrashPolicy {
    return new LspSessionCrashPolicy(
      config.maxCrashRestarts,
      config.crashWindowMs,
      config.restartBaseDelayMs,
      config.now
    )
  }

  get restartCount(): number {
    return this.count
  }

  reset(): void {
    this.count = 0
    this.timestamps.length = 0
  }

  recordCrash(): { shouldRestart: true; delayMs: number } | { shouldRestart: false } {
    const currentNow = this.now()
    const cutoff = currentNow - this.crashWindowMs
    while (this.timestamps.length > 0 && this.timestamps[0] < cutoff) {
      this.timestamps.shift()
    }
    if (this.timestamps.length >= this.maxCrashRestarts) {
      return { shouldRestart: false }
    }
    this.timestamps.push(currentNow)
    this.count += 1
    const delayMs = this.restartBaseDelayMs * 2 ** (this.timestamps.length - 1)
    return { shouldRestart: true, delayMs }
  }

  async recoverOrThrow(params: {
    detail: string
    timers: LspSessionOneShotTimers
    isStopped: () => boolean
    onDegraded: () => void
    onExhausted: () => void
    retryStart: () => Promise<void>
  }): Promise<void> {
    params.timers.clearIdle()
    const decision = this.recordCrash()
    if (!decision.shouldRestart) {
      params.onExhausted()
      throw new Error(params.detail)
    }
    params.onDegraded()
    await params.timers.scheduleRestart(decision.delayMs, async () => {
      if (params.isStopped()) {
        throw new Error('LSP session stopped')
      }
      await params.retryStart()
    })
  }

  async handleCycleFailure(
    error: unknown,
    params: {
      timers: LspSessionOneShotTimers
      isStopped: () => boolean
      onDegraded: (detail: string) => void
      onExhausted: (detail: string) => void
      retryStart: () => Promise<void>
    }
  ): Promise<void> {
    const detail = error instanceof Error ? error.message : String(error)
    if (error instanceof LspSpawnFailureError) {
      params.onExhausted(detail)
      throw error
    }
    await this.recoverOrThrow({
      detail,
      timers: params.timers,
      isStopped: params.isStopped,
      onDegraded: () => params.onDegraded(detail),
      onExhausted: () => params.onExhausted(detail),
      retryStart: params.retryStart
    })
  }
}

export class LspSessionOneShotTimers {
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private restartTimer: ReturnType<typeof setTimeout> | undefined
  private restartReject: ((error: Error) => void) | null = null

  armIdle(delayMs: number, onFire: () => void): void {
    this.clearIdle()
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      onFire()
    }, delayMs)
    this.idleTimer.unref?.()
  }

  clearIdle(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
  }

  scheduleRestart(delayMs: number, onFire: () => Promise<void>): Promise<void> {
    this.clearRestart(new Error('LSP session restart superseded'))
    const pending = new Promise<void>((resolve, reject) => {
      this.restartReject = (error: Error) => {
        this.restartReject = null
        reject(error)
      }
      this.restartTimer = setTimeout(() => {
        this.restartTimer = undefined
        this.restartReject = null
        onFire().then(resolve, reject)
      }, delayMs)
      this.restartTimer.unref?.()
    })
    // Guard background backoff promises when no active RPC caller is awaiting readyPromise.
    pending.then(undefined, () => {})
    return pending
  }

  clearRestart(reason: Error = new Error('LSP session stopped')): void {
    if (this.restartTimer !== undefined) {
      clearTimeout(this.restartTimer)
      this.restartTimer = undefined
    }
    const rejectPending = this.restartReject
    this.restartReject = null
    rejectPending?.(reason)
  }

  clearAll(reason?: Error): void {
    this.clearIdle()
    this.clearRestart(reason)
  }
}

export function buildLspSessionStatusSnapshot(params: {
  sessionKey: string
  descriptor: LspServerDescriptor
  state: LspSessionLifecycleState
  projectRoot: string
  executionHostId: string
  caps: LspSessionCapabilityState
  errorMessage: string | null
  restartCount: number
  serviceGeneration?: number
  trustedWorkspace: boolean
}): LspSessionStatusSnapshot {
  let latestProgress: LspWorkDoneProgressPayload | null = null
  for (const progress of params.caps.activeProgressTokens.values()) {
    latestProgress = progress
  }
  const { capabilities, dynamicCapabilities, activeToolchainLabel, activeToolchainPath } =
    params.caps
  return {
    sessionKey: params.sessionKey,
    serverId: params.descriptor.id,
    displayName: params.descriptor.displayName,
    languageIds: [...params.descriptor.languageIds],
    ...(params.descriptor.fileExtensions && params.descriptor.fileExtensions.length > 0
      ? { fileExtensions: [...params.descriptor.fileExtensions] }
      : {}),
    state: params.state,
    projectRoot: params.projectRoot,
    executionHostId: params.executionHostId,
    diffSnapshotStrategy: params.descriptor.diffSnapshotStrategy,
    ...(capabilities ? { capabilities } : {}),
    ...(Object.keys(dynamicCapabilities).length > 0 ? { dynamicCapabilities } : {}),
    ...(activeToolchainLabel ? { activeToolchainLabel } : {}),
    ...(activeToolchainPath ? { activeToolchainPath } : {}),
    progress: latestProgress,
    errorMessage: params.errorMessage,
    restartCount: params.restartCount,
    ...(params.serviceGeneration !== undefined
      ? { serviceGeneration: params.serviceGeneration }
      : {}),
    trustedWorkspace: params.trustedWorkspace
  }
}

export function buildLspClientDocumentSyncReceipt(params: {
  sessionKey: string
  serverId: string
  serviceGeneration: number
  state: LspSessionLifecycleState
  verdict: { synced: boolean; confirmedClientVersion?: number; documentStamp?: string }
  snapshot?: LspSessionStatusSnapshot
}): LspServerDocumentSyncReceipt {
  return {
    sessionKey: params.sessionKey,
    serverId: params.serverId,
    serviceGeneration: params.serviceGeneration,
    state: params.state,
    synced: params.verdict.synced,
    ...(params.verdict.confirmedClientVersion !== undefined
      ? { confirmedClientVersion: params.verdict.confirmedClientVersion }
      : {}),
    ...(params.verdict.documentStamp ? { documentStamp: params.verdict.documentStamp } : {}),
    ...(params.snapshot ? { session: params.snapshot } : {})
  }
}
