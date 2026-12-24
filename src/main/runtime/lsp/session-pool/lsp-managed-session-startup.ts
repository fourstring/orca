import type * as Rpc from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { ContentLengthJsonRpcChannel } from '../jsonrpc-framing/content-length-jsonrpc-channel'
import { createAbortError } from '../jsonrpc-framing/jsonrpc-channel-protocol'
import type * as Spawner from '../process-launch/lsp-host-process-spawner'
import type { LspSessionDocumentTracker } from './lsp-session-document-tracker'
import type { LspSessionCapabilityState } from './lsp-session-dynamic-capabilities'
import { awaitWithAbort, type LspManagedSessionConfig } from './lsp-session-pool-types'
import * as Conn from './lsp-session-process-connection'

export function ensureManagedLspSessionReady(params: {
  sessionKey: string
  disposed: boolean
  state: Rpc.LspSessionLifecycleState
  errorMessage: string | null
  readyPromise: Promise<void> | null
  startCycle: () => Promise<void>
  setReadyPromise: (p: Promise<void>) => void
  signal?: AbortSignal
}): Promise<void> {
  if (params.signal?.aborted) {
    return Promise.reject(createAbortError(params.signal.reason))
  }
  if (params.disposed) {
    return Promise.reject(new Error(`LSP session "${params.sessionKey}" is disposed`))
  }
  if (params.state === 'error') {
    return Promise.reject(new Error(params.errorMessage ?? 'LSP session is in error state'))
  }
  let ready = params.readyPromise
  if (!ready) {
    ready = params.startCycle()
    ready.then(undefined, () => {})
    params.setReadyPromise(ready)
  }
  return awaitWithAbort(ready, params.signal)
}

export type ConnectedManagedLspCycle = {
  proc: Spawner.SpawnedLspServerProcess
  channel: ContentLengthJsonRpcChannel
  initialState: 'indexing' | 'ready'
}

export function buildManagedCloseDispatchHooks(params: {
  sessionKey: string
  config: LspManagedSessionConfig
  isLive: () => boolean
  currentGeneration: () => number
  getChannel: () => ContentLengthJsonRpcChannel | null
  getProc: () => Spawner.SpawnedLspServerProcess | null
  onAllClosed: () => void
}) {
  return {
    isLive: params.isLive,
    currentGeneration: params.currentGeneration,
    send: (m: string, p: unknown) =>
      Conn.sendTranslatedChannelNotification(params.getChannel(), params.getProc(), m, p),
    onDocumentClosed: (uri: string) => params.config.onDocumentClosed?.(params.sessionKey, uri),
    onSyncProgress: (uri: string) => params.config.onDocumentSyncProgress?.(params.sessionKey, uri),
    onAllClosed: params.onAllClosed
  }
}

export function buildManagedSyncAndCloseHooks(params: {
  sessionKey: string
  config: LspManagedSessionConfig
  isLive: () => boolean
  currentGeneration: () => number
  getChannel: () => ContentLengthJsonRpcChannel | null
  getProc: () => Spawner.SpawnedLspServerProcess | null
  isActiveSession: () => boolean
  armIdleTimer: () => void
}) {
  return buildManagedCloseDispatchHooks({
    sessionKey: params.sessionKey,
    config: params.config,
    isLive: params.isLive,
    currentGeneration: params.currentGeneration,
    getChannel: params.getChannel,
    getProc: params.getProc,
    onAllClosed: () => {
      if (params.isActiveSession()) {
        params.armIdleTimer()
      }
    }
  })
}

export async function executeManagedLspStartupCycle(params: {
  gen: number
  sessionKey: string
  config: LspManagedSessionConfig
  projectRootUri: string
  signal: AbortSignal
  caps: LspSessionCapabilityState
  documents: LspSessionDocumentTracker
  getState: () => Rpc.LspSessionLifecycleState
  isCurrentActiveCycle: () => boolean
  setState: (next: Rpc.LspSessionLifecycleState, errorMessage: string | null) => void
  emitStatus: () => void
  onProcessExited: (exit: Spawner.SpawnedLspProcessExit) => void
}): Promise<ConnectedManagedLspCycle> {
  const { config, caps, documents } = params
  const connected = await Conn.launchAndInitializeLspConnection({
    config,
    projectRootUri: params.projectRootUri,
    signal: params.signal,
    activeProgressTokens: caps.activeProgressTokens,
    registeredCapabilitiesById: caps.registeredCapabilitiesById,
    isCancelled: () => !params.isCurrentActiveCycle(),
    isDocumentShadow: (uri) => documents.isShadow(uri),
    attributeDiagnostic: (uri, ver) => documents.attributeDiagnosticsPush(uri, params.gen, ver),
    getOpenDocuments: config.getOpenDocuments ?? (() => documents.getOpenDocuments()),
    onCapabilitiesUpdated: (dyn, globs, specs) => {
      caps.applyDynamicUpdate(dyn, globs, specs, config)
      params.emitStatus()
    },
    onProgressUpdated: () => {
      const next = caps.reconcileProgressLifecycle(params.getState())
      if (next) {
        params.setState(next, null)
      } else {
        params.emitStatus()
      }
    },
    onServerFailureMessage: (severity, msg) => {
      if (params.isCurrentActiveCycle()) {
        caps.activeProgressTokens.clear()
        params.setState(severity, msg)
      }
    },
    onProcessExited: params.onProcessExited
  })
  if (!connected) {
    throw new Error(`LSP session "${params.sessionKey}" stopped during startup`)
  }
  caps.capabilities = connected.capabilities
  caps.setActiveToolchain(connected.activeToolchainPath, connected.activeToolchainLabel)
  // Replay open buffers onto the channel before announcing ready/indexing so listeners see synced text.
  documents.replayAllOpen(params.gen, (m, p) =>
    Conn.sendTranslatedChannelNotification(connected.channel, connected.proc, m, p)
  )
  return {
    proc: connected.proc,
    channel: connected.channel,
    initialState: caps.activeProgressTokens.size > 0 ? 'indexing' : 'ready'
  }
}

export async function runManagedLspProcessCycle(params: {
  gen: number
  sessionKey: string
  config: LspManagedSessionConfig
  projectRootUri: string
  signal: AbortSignal
  caps: LspSessionCapabilityState
  documents: LspSessionDocumentTracker
  getState: () => Rpc.LspSessionLifecycleState
  isCurrentActiveCycle: () => boolean
  setState: (next: Rpc.LspSessionLifecycleState, errorMessage: string | null) => void
  emitStatus: () => void
  onProcessExited: (exit: Spawner.SpawnedLspProcessExit) => void
  onConnected: (connected: ConnectedManagedLspCycle) => void
  onRecoverFailure: (error: unknown) => Promise<void>
}): Promise<void> {
  params.caps.resetForCycle()
  params.setState('starting', null)
  try {
    const connected = await executeManagedLspStartupCycle(params)
    params.onConnected(connected)
  } catch (error) {
    if (!params.isCurrentActiveCycle()) {
      throw error
    }
    await params.onRecoverFailure(error)
  }
}
