import {
  canonicalExecutionHostId,
  LOCAL_EXECUTION_HOST_ID
} from '../../../../shared/execution-host/execution-host'
import type { LspServerDescriptor } from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import type { LspServerPushEvent } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  comparablePathKey,
  isPathInsideWorkspaceRoot,
  type LspDescriptorRegistry,
  type LspProjectRootProbeFs
} from '../descriptor-registry/lsp-descriptor-registry'
import { createAbortError } from '../jsonrpc-framing/jsonrpc-channel-protocol'
import type { LspWatchedFileSpec } from '../file-watching/lsp-watched-file-matcher'
import type { LspProcessSpawner } from '../process-launch/lsp-host-process-spawner'
import type { ClangdCompileCommandsProbeFs } from '../toolchain-discovery/clangd-compile-commands-locator'
import type { RustToolchainProbeFn } from '../toolchain-discovery/lsp-session-toolchain-probes'
import type { PythonInterpreterProbeDeps } from '../toolchain-discovery/python-interpreter-probe'
import type { TypeScriptTsdkProbeFs } from '../toolchain-discovery/typescript-tsdk-probe'
import type { LspManagedSession } from './lsp-managed-session'
import type {
  LspApplyWorkspaceEditHandler,
  LspDiagnosticBackpressureTransform,
  LspWorkspaceConfigurationProvider
} from './lsp-session-dynamic-capabilities'

export const FORBIDDEN_CLIENT_LSP_METHODS = new Set([
  'initialize',
  'initialized',
  'shutdown',
  'exit',
  'textDocument/didOpen',
  'textDocument/didChange',
  'textDocument/didSave',
  'textDocument/didClose'
])

export function assertAllowedClientLspMethod(method: string): void {
  if (FORBIDDEN_CLIENT_LSP_METHODS.has(method.trim())) {
    throw new Error(
      `LSP method "${method}" is managed by LspSessionSupervisor; use lifecycle RPCs or lsp.syncDocument instead`
    )
  }
}

export function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise
  }
  if (signal.aborted) {
    return Promise.reject(createAbortError(signal.reason))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(createAbortError(signal.reason))
    }
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        cleanup()
        resolve(value)
      },
      (error: unknown) => {
        cleanup()
        reject(error)
      }
    )
  })
}

export type LspWorkspaceTrustEvaluation = {
  trusted: boolean
  disallowedArgs?: readonly string[]
}

export type LspWorkspaceTrustEvaluator = (params: {
  executionHostId: string
  projectRoot: string
  descriptor?: LspServerDescriptor
}) => Promise<LspWorkspaceTrustEvaluation> | LspWorkspaceTrustEvaluation

export type LspWatchedFileChange = {
  filePath: string
  type: 1 | 2 | 3
}

export type LspWatchedFilesRegistrationEvent = {
  sessionKey: string
  serverId: string
  executionHostId: string
  projectRoot: string
  globs: readonly string[]
  watchers: readonly LspWatchedFileSpec[]
}

export type LspSessionSupervisorOptions = {
  registry?: LspDescriptorRegistry
  spawner?: LspProcessSpawner
  probeFs?: LspProjectRootProbeFs
  tsdkProbeFs?: TypeScriptTsdkProbeFs
  pythonProbeDeps?: PythonInterpreterProbeDeps
  clangdProbeFs?: ClangdCompileCommandsProbeFs
  rustToolchainProbe?: RustToolchainProbeFn
  maxConcurrentHeavyweightSessions?: number
  idleShutdownMs?: number
  initializeTimeoutMs?: number
  defaultRequestTimeoutMs?: number
  shutdownTimeoutMs?: number
  killFallbackMs?: number
  maxCrashRestarts?: number
  crashWindowMs?: number
  restartBaseDelayMs?: number
  externalDefinitionAllowanceTtlMs?: number
  now?: () => number
}

export type LspManagedSessionConfig = {
  sessionKey: string
  executionHostId: string
  projectRoot: string
  workspaceBoundary?: string
  untrustedSubpaths?: Iterable<string>
  descriptor: LspServerDescriptor
  trustedWorkspace: boolean
  disallowedArgs?: readonly string[]
  spawner: LspProcessSpawner
  probeFs?: LspProjectRootProbeFs
  tsdkProbeFs?: TypeScriptTsdkProbeFs
  pythonProbeDeps?: PythonInterpreterProbeDeps
  clangdProbeFs?: ClangdCompileCommandsProbeFs
  rustToolchainProbe?: RustToolchainProbeFn
  idleShutdownMs: number
  initializeTimeoutMs: number
  defaultRequestTimeoutMs: number
  shutdownTimeoutMs: number
  killFallbackMs: number
  maxCrashRestarts: number
  crashWindowMs: number
  restartBaseDelayMs: number
  now: () => number
  onEmitEvent: (event: LspServerPushEvent) => void
  onIdleExpired: (session: LspManagedSession) => void
  onDocumentClosed?: (sessionKey: string, documentUri: string) => void
  onSessionStopping?: (session: LspManagedSession) => void
  onSessionCrashed?: (sessionKey: string) => void
  onDocumentSyncProgress?: (sessionKey: string, documentUri: string) => void
  onWatchedFilesGlobsChanged: (
    globs: readonly string[],
    watchers: readonly LspWatchedFileSpec[]
  ) => void
  getConfigurationProvider: () => LspWorkspaceConfigurationProvider | null
  getApplyWorkspaceEditHandler: () => LspApplyWorkspaceEditHandler | null
  getDiagnosticBackpressureTransform: () => LspDiagnosticBackpressureTransform | null
  getOpenDocuments?: () => readonly { documentUri: string; filePath: string }[]
}

export type LspEventSubscriber = {
  listener: (event: LspServerPushEvent) => void
  executionHostId?: string
  workspaceRoot?: string
}

export type LspSessionPoolHooks = {
  getWorkspaceTrustEvaluator: () => LspWorkspaceTrustEvaluator | null
  getConfigurationProvider: () => LspWorkspaceConfigurationProvider | null
  getApplyWorkspaceEditHandler: () => LspApplyWorkspaceEditHandler | null
  getDiagnosticBackpressureTransform: () => LspDiagnosticBackpressureTransform | null
  onBroadcastEvent: (
    session: LspManagedSession,
    event: LspServerPushEvent,
    options?: { skipRetention?: boolean }
  ) => void
  onWatchedFilesRegistration: (event: LspWatchedFilesRegistrationEvent) => void
  onDocumentClosed?: (sessionKey: string, documentUri: string) => void
  onSessionStopping?: (session: LspManagedSession) => void
  onSessionCrashed?: (sessionKey: string) => void
  onDocumentSyncProgress?: (sessionKey: string, documentUri: string) => void
}

export type LspSessionPoolSettings = {
  registry: LspDescriptorRegistry
  spawner: LspProcessSpawner
  probeFs?: LspProjectRootProbeFs
  tsdkProbeFs?: TypeScriptTsdkProbeFs
  pythonProbeDeps?: PythonInterpreterProbeDeps
  clangdProbeFs?: ClangdCompileCommandsProbeFs
  rustToolchainProbe?: RustToolchainProbeFn
  maxConcurrentHeavyweightSessions: number
  idleShutdownMs: number
  initializeTimeoutMs: number
  defaultRequestTimeoutMs: number
  shutdownTimeoutMs: number
  killFallbackMs: number
  maxCrashRestarts: number
  crashWindowMs: number
  restartBaseDelayMs: number
  now: () => number
  hooks: LspSessionPoolHooks
}

export function normalizeLspExecutionHostKey(executionHostId: string | undefined): string {
  const trimmed = executionHostId?.trim()
  if (!trimmed) {
    return LOCAL_EXECUTION_HOST_ID
  }
  return canonicalExecutionHostId(trimmed) ?? trimmed
}

export function composeLspSessionKey(
  executionHostId: string,
  projectRoot: string,
  serverId: string
): string {
  return JSON.stringify([
    normalizeLspExecutionHostKey(executionHostId),
    comparablePathKey(projectRoot),
    serverId
  ])
}

export function matchesSessionScopeFilter(
  session: LspManagedSession,
  filter: {
    executionHostId?: string | null
    workspaceRoot?: string | null
    filePath?: string
    sessionKey?: string
    serverId?: string
  }
): boolean {
  if (filter.sessionKey && session.sessionKey !== filter.sessionKey) {
    return false
  }
  if (filter.serverId && session.descriptor.id !== filter.serverId) {
    return false
  }
  if (filter.executionHostId && session.executionHostId !== filter.executionHostId) {
    return false
  }
  if (
    filter.workspaceRoot &&
    !isPathInsideWorkspaceRoot(session.projectRoot, filter.workspaceRoot) &&
    !isPathInsideWorkspaceRoot(filter.workspaceRoot, session.projectRoot)
  ) {
    return false
  }
  if (filter.filePath && !isPathInsideWorkspaceRoot(filter.filePath, session.projectRoot)) {
    return false
  }
  return true
}

export function selectHeavyweightEvictionVictims(
  sessions: Iterable<LspManagedSession>,
  incomingKey: string,
  maxConcurrentHeavyweightSessions: number
): LspManagedSession[] {
  const activeHeavyweight = [...sessions].filter(
    (session) =>
      session.sessionKey !== incomingKey &&
      session.descriptor.heavyweight === true &&
      session.lifecycleState !== 'stopped' &&
      session.lifecycleState !== 'error'
  )
  if (activeHeavyweight.length < maxConcurrentHeavyweightSessions) {
    return []
  }
  const evictable = activeHeavyweight
    .filter((session) => session.realOpenDocumentCount === 0)
    .sort((left, right) => left.lastActiveTimestamp - right.lastActiveTimestamp)

  const toEvictCount = activeHeavyweight.length - maxConcurrentHeavyweightSessions + 1
  return evictable.slice(0, toEvictCount)
}
