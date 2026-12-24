import type { LspWorkDoneProgressPayload } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { ContentLengthJsonRpcChannel } from '../jsonrpc-framing/content-length-jsonrpc-channel'
import type { LspWatchedFileSpec } from '../file-watching/lsp-watched-file-matcher'
import { JsonRpcRemoteError } from '../jsonrpc-framing/jsonrpc-channel-protocol'
import { filterCandidatesForWorkspaceTrust } from '../process-launch/lsp-command-candidate-resolver'
import type {
  SpawnedLspProcessExit,
  SpawnedLspServerProcess
} from '../process-launch/lsp-host-process-spawner'
import {
  applySessionToolchainToConfig,
  bindSessionToolchainForProcess,
  formatToolchainLaunchFailure,
  prepareLspToolchainLaunch
} from '../toolchain-discovery/lsp-session-toolchain-probes'
import { buildLspInitializeParams } from './lsp-client-capabilities'
import { sanitizeUntrustedLspInitializationOptions } from '../security/lsp-untrusted-payload-sanitizer'
import {
  handleIncomingServerNotification,
  type DynamicCapabilityRegistration
} from './lsp-session-dynamic-capabilities'
import type { LspManagedSessionConfig } from './lsp-session-pool-types'
import { LspSpawnFailureError } from './lsp-session-process-shutdown'
import {
  buildEffectiveLspWorkspaceSettings,
  handleIncomingServerRequest
} from './lsp-session-server-requests'

export type LspSessionConnectionParams = {
  config: LspManagedSessionConfig
  projectRootUri: string
  signal?: AbortSignal
  activeProgressTokens: Map<string | number, LspWorkDoneProgressPayload>
  registeredCapabilitiesById: Map<string, DynamicCapabilityRegistration>
  isCancelled: () => boolean
  isDocumentShadow: (documentUri: string) => boolean
  attributeDiagnostic?: (
    documentUri: string,
    version: number | undefined
  ) => { serviceGeneration?: number; documentStamp?: string }
  getOpenDocuments?: () => readonly { documentUri: string; filePath: string }[]
  onCapabilitiesUpdated: (
    dynamicCapabilities: Record<string, unknown>,
    watchedGlobs: string[],
    watchedSpecs: LspWatchedFileSpec[]
  ) => void
  onProgressUpdated: () => void
  onServerFailureMessage?: (severity: 'error' | 'degraded', message: string) => void
  onProcessExited: (exit: SpawnedLspProcessExit) => void
}

export type EstablishedLspSessionConnection = {
  proc: SpawnedLspServerProcess
  channel: ContentLengthJsonRpcChannel
  capabilities: Record<string, unknown>
  activeToolchainLabel?: string
  activeToolchainPath: string
}

export async function sendTranslatedChannelRequest(params: {
  channel: ContentLengthJsonRpcChannel | null
  proc: SpawnedLspServerProcess | null
  sessionKey: string
  method: string
  lspParams: unknown
  signal?: AbortSignal
  timeoutMs: number
}): Promise<unknown> {
  if (!params.channel || !params.proc) {
    throw new Error(`LSP session "${params.sessionKey}" channel is unavailable`)
  }
  const translator = params.proc.uriTranslator
  const wireParams =
    translator && params.lspParams !== undefined
      ? translator.rewriteHostToGuestPayload(params.lspParams)
      : params.lspParams
  const rawResult = await params.channel.sendRequest(params.method, wireParams, {
    signal: params.signal,
    timeoutMs: params.timeoutMs
  })
  return translator ? translator.rewriteGuestToHostPayload(rawResult) : rawResult
}

export function sendTranslatedChannelNotification(
  channel: ContentLengthJsonRpcChannel | null,
  proc: SpawnedLspServerProcess | null,
  method: string,
  lspParams: unknown
): void {
  if (!channel || !proc) {
    return
  }
  const wireParams =
    proc.uriTranslator && lspParams !== undefined
      ? proc.uriTranslator.rewriteHostToGuestPayload(lspParams)
      : lspParams
  channel.sendNotification(method, wireParams)
}

export async function launchAndInitializeLspConnection(
  params: LspSessionConnectionParams
): Promise<EstablishedLspSessionConnection | null> {
  const { config } = params
  if (
    filterCandidatesForWorkspaceTrust(
      config.descriptor,
      config.trustedWorkspace,
      config.projectRoot,
      config.workspaceBoundary
    ).length === 0
  ) {
    throw new LspSpawnFailureError(
      `No eligible command candidates for LSP server "${config.descriptor.displayName}" (trusted=${String(config.trustedWorkspace)})`
    )
  }
  const toolchain = await prepareLspToolchainLaunch({
    descriptor: config.descriptor,
    executionHostId: config.executionHostId,
    projectRoot: config.projectRoot,
    workspaceBoundary: config.workspaceBoundary,
    trustedWorkspace: config.trustedWorkspace,
    signal: params.signal,
    probeFs: config.probeFs,
    tsdkProbeFs: config.tsdkProbeFs,
    pythonProbeDeps: config.pythonProbeDeps,
    clangdProbeFs: config.clangdProbeFs,
    rustToolchainProbe: config.rustToolchainProbe
  })
  if (params.isCancelled()) {
    return null
  }
  let proc: SpawnedLspServerProcess
  try {
    proc = await config.spawner.spawnServerProcess({
      executionHostId: config.executionHostId,
      projectRoot: config.projectRoot,
      workspaceBoundary: config.workspaceBoundary,
      descriptor: toolchain.descriptor,
      trustedWorkspace: config.trustedWorkspace,
      disallowedArgs: config.disallowedArgs,
      extraArgs: toolchain.extraArgs,
      extraEnv: toolchain.extraEnv,
      signal: params.signal
    })
  } catch (error) {
    const rawDetail = error instanceof Error ? error.message : String(error)
    const detail = formatToolchainLaunchFailure(
      config.descriptor.id,
      rawDetail,
      toolchain.missingBinaryGuidance
    )
    throw new LspSpawnFailureError(detail, error)
  }

  if (params.isCancelled()) {
    await proc.kill()
    return null
  }

  const channel = new ContentLengthJsonRpcChannel({
    readable: proc.stdout,
    writable: proc.stdin
  })

  const translator = proc.uriTranslator
  const activeToolchain = bindSessionToolchainForProcess(toolchain.sessionToolchain, translator)
  const msgCtx = {
    sessionKey: config.sessionKey,
    serverId: config.descriptor.id,
    executionHostId: config.executionHostId,
    projectRoot: config.projectRoot,
    workspaceBoundary: config.workspaceBoundary,
    projectRootUri: params.projectRootUri,
    descriptor: config.descriptor,
    trustedWorkspace: config.trustedWorkspace,
    activeToolchain,
    activeProgressTokens: params.activeProgressTokens,
    registeredCapabilitiesById: params.registeredCapabilitiesById,
    isDocumentShadow: params.isDocumentShadow,
    attributeDiagnostic: params.attributeDiagnostic,
    getOpenDocuments: config.getOpenDocuments ?? params.getOpenDocuments,
    getConfigurationProvider: config.getConfigurationProvider,
    getApplyWorkspaceEditHandler: config.getApplyWorkspaceEditHandler,
    getDiagnosticBackpressureTransform: config.getDiagnosticBackpressureTransform,
    onCapabilitiesUpdated: params.onCapabilitiesUpdated,
    onProgressUpdated: params.onProgressUpdated,
    onServerFailureMessage: params.onServerFailureMessage,
    emitPushEvent: config.onEmitEvent
  }

  channel.onRequest(async (method, rawParams) => {
    const hostParams = translator ? translator.rewriteGuestToHostPayload(rawParams) : rawParams
    const hostResult = await handleIncomingServerRequest(msgCtx, method, hostParams)
    return translator ? translator.rewriteHostToGuestPayload(hostResult) : hostResult
  })

  channel.onNotification((method, rawParams) => {
    const hostParams = translator ? translator.rewriteGuestToHostPayload(rawParams) : rawParams
    handleIncomingServerNotification(msgCtx, method, hostParams)
  })

  // Hand off crash ownership to onProcessExited only after `initialize` + `initialized` complete.
  let liveAfterInit = false
  let initExit: SpawnedLspProcessExit | null = null
  const toInitExitError = (exit: SpawnedLspProcessExit): Error => {
    const detail = exit.stderrTail.trim()
    const formatted = formatToolchainLaunchFailure(
      config.descriptor.id,
      detail,
      toolchain.missingBinaryGuidance
    )
    return formatted !== detail
      ? new LspSpawnFailureError(formatted)
      : new Error(
          `LSP server exited during initialize (code=${String(exit.code)}, signal=${String(exit.signal)})${detail ? `: ${detail}` : ''}`
        )
  }
  void proc.exited.then((exit) => {
    if (liveAfterInit) {
      params.onProcessExited(exit)
    } else {
      initExit = exit
      channel.dispose(toInitExitError(exit))
    }
  })

  const baseInitOptions = sanitizeUntrustedLspInitializationOptions({
    descriptor: config.descriptor,
    trustedWorkspace: config.trustedWorkspace,
    projectRoot: config.projectRoot,
    workspaceBoundary: config.workspaceBoundary
  })
  const initOptions = applySessionToolchainToConfig({
    base: baseInitOptions,
    descriptor: config.descriptor,
    trustedWorkspace: config.trustedWorkspace,
    toolchain: activeToolchain
  })
  const hostInitParams = buildLspInitializeParams({
    projectRoot: config.projectRoot,
    projectRootUri: params.projectRootUri,
    isWslGuest: proc.wslDistro !== null,
    initializationOptions: initOptions
  })
  const wireInitParams = translator
    ? translator.rewriteHostToGuestPayload(hostInitParams)
    : hostInitParams

  try {
    const initResult = await channel.sendRequest<{ capabilities?: Record<string, unknown> }>(
      'initialize',
      wireInitParams,
      { timeoutMs: config.initializeTimeoutMs, signal: params.signal }
    )
    if (params.isCancelled()) {
      channel.dispose()
      await proc.kill()
      return null
    }
    channel.sendNotification('initialized', {})
    // Push initial settings after `initialized` so servers like basedpyright <= 1.38.1 / pyright unlock workspace init.
    const initialSettings = buildEffectiveLspWorkspaceSettings({
      descriptor: config.descriptor,
      trustedWorkspace: config.trustedWorkspace,
      projectRoot: config.projectRoot,
      workspaceBoundary: config.workspaceBoundary,
      toolchain: activeToolchain
    })
    sendTranslatedChannelNotification(channel, proc, 'workspace/didChangeConfiguration', {
      settings: initialSettings ?? {}
    })
    liveAfterInit = true
    return {
      proc,
      channel,
      capabilities: initResult?.capabilities ?? {},
      activeToolchainPath: toolchain.activeToolchainPath ?? proc.resolvedCommand,
      ...(toolchain.activeToolchainLabel
        ? { activeToolchainLabel: toolchain.activeToolchainLabel }
        : {})
    }
  } catch (error) {
    const killedForTimeoutOrCancel =
      params.isCancelled() ||
      Boolean(params.signal?.aborted) ||
      (error instanceof Error && error.message.includes('timed out'))
    await Promise.resolve()
    channel.dispose()
    await proc.kill()
    if (initExit) {
      throw toInitExitError(initExit)
    }
    if (!killedForTimeoutOrCancel && !(error instanceof JsonRpcRemoteError)) {
      throw toInitExitError(await proc.exited)
    }
    throw error
  }
}
