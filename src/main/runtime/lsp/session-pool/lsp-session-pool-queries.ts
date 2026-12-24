import path from 'node:path'
import type { LspServerDescriptor } from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import type {
  LspExpectedServerDocumentStamp,
  LspRequestResponseItem,
  LspSessionStatusSnapshot
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { mergeWatchedFileChangeType } from '../file-watching/lsp-watched-file-coalescer'
import { matchesAnyWatchedFileSpec } from '../file-watching/lsp-watched-file-matcher'
import {
  isWindowsStylePath,
  normalizeHostFilesystemPath
} from '../descriptor-registry/lsp-project-root-resolver'
import { createAbortError, toJsonRpcErrorObject } from '../jsonrpc-framing/jsonrpc-channel-protocol'
import { hostPathToFileUri } from '../process-launch/wsl-lsp-uri-translator'
import { executeStampFencedSessionRequest } from './lsp-document-stamp-ledger'
import type { LspExternalDefinitionAllowanceStore } from './lsp-external-definition-allowance-store'
import { LspManagedSession } from './lsp-managed-session'
import { sessionSupportsLspRequestMethod } from './lsp-method-capability-match'
import {
  awaitWithAbort,
  matchesSessionScopeFilter,
  normalizeLspExecutionHostKey,
  type LspSessionPoolSettings,
  type LspWatchedFileChange,
  type LspWorkspaceTrustEvaluation,
  type LspWorkspaceTrustEvaluator
} from './lsp-session-pool-types'

export function isPromiseLike<T>(value: Promise<T> | T): value is Promise<T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'then' in value &&
    typeof value.then === 'function'
  )
}

export function evaluateWorkspaceTrustForDocument(params: {
  evaluator: LspWorkspaceTrustEvaluator | null
  executionHostId: string
  workspaceRoot: string | null
  filePath: string
  signal?: AbortSignal
}): Promise<boolean> | boolean {
  if (params.signal?.aborted) {
    return Promise.reject(createAbortError(params.signal.reason))
  }
  if (!params.evaluator) {
    return false
  }
  const normalizedFile = normalizeHostFilesystemPath(params.filePath)
  const pathApi = isWindowsStylePath(normalizedFile) ? path.win32 : path.posix
  const probeRoot = params.workspaceRoot
    ? normalizeHostFilesystemPath(params.workspaceRoot)
    : pathApi.dirname(normalizedFile)
  const result = params.evaluator({
    executionHostId: params.executionHostId,
    projectRoot: probeRoot
  })
  if (!isPromiseLike(result)) {
    return result.trusted
  }
  return awaitWithAbort(result, params.signal).then((verdict) => verdict.trusted)
}

export function collectOpenDocumentsForHost(
  sessions: Iterable<LspManagedSession>,
  executionHostId: string
): { documentUri: string; filePath: string }[] {
  const hostKey = normalizeLspExecutionHostKey(executionHostId)
  const collected: { documentUri: string; filePath: string }[] = []
  for (const session of sessions) {
    if (
      session.lifecycleState !== 'stopped' &&
      normalizeLspExecutionHostKey(session.executionHostId) === hostKey
    ) {
      collected.push(...session.getOpenDocuments())
    }
  }
  return collected
}

export function createPoolManagedSession(params: {
  sessionKey: string
  executionHostId: string
  projectRoot: string
  workspaceBoundary?: string
  untrustedSubpaths?: Iterable<string>
  descriptor: LspServerDescriptor
  trust: LspWorkspaceTrustEvaluation
  settings: LspSessionPoolSettings
  allSessions: () => Iterable<LspManagedSession>
  onIdleExpired: (session: LspManagedSession) => void
}): LspManagedSession {
  const {
    sessionKey,
    executionHostId,
    projectRoot,
    workspaceBoundary,
    untrustedSubpaths,
    descriptor,
    trust,
    settings
  } = params
  const session: LspManagedSession = new LspManagedSession({
    sessionKey,
    executionHostId,
    projectRoot,
    workspaceBoundary,
    untrustedSubpaths,
    descriptor,
    trustedWorkspace: trust.trusted,
    disallowedArgs: trust.disallowedArgs,
    spawner: settings.spawner,
    probeFs: settings.probeFs,
    tsdkProbeFs: settings.tsdkProbeFs,
    pythonProbeDeps: settings.pythonProbeDeps,
    clangdProbeFs: settings.clangdProbeFs,
    rustToolchainProbe: settings.rustToolchainProbe,
    idleShutdownMs: settings.idleShutdownMs,
    initializeTimeoutMs: settings.initializeTimeoutMs,
    defaultRequestTimeoutMs: settings.defaultRequestTimeoutMs,
    shutdownTimeoutMs: settings.shutdownTimeoutMs,
    killFallbackMs: settings.killFallbackMs,
    maxCrashRestarts: settings.maxCrashRestarts,
    crashWindowMs: settings.crashWindowMs,
    restartBaseDelayMs: settings.restartBaseDelayMs,
    now: settings.now,
    onEmitEvent: (event) => settings.hooks.onBroadcastEvent(session, event),
    onIdleExpired: params.onIdleExpired,
    onDocumentClosed: settings.hooks.onDocumentClosed,
    onSessionStopping: settings.hooks.onSessionStopping,
    onSessionCrashed: settings.hooks.onSessionCrashed,
    onDocumentSyncProgress: settings.hooks.onDocumentSyncProgress,
    onWatchedFilesGlobsChanged: (globs, watchers) =>
      settings.hooks.onWatchedFilesRegistration({
        sessionKey,
        serverId: descriptor.id,
        executionHostId,
        projectRoot,
        globs,
        watchers
      }),
    getConfigurationProvider: settings.hooks.getConfigurationProvider,
    getApplyWorkspaceEditHandler: settings.hooks.getApplyWorkspaceEditHandler,
    getDiagnosticBackpressureTransform: settings.hooks.getDiagnosticBackpressureTransform,
    getOpenDocuments: () => collectOpenDocumentsForHost(params.allSessions(), executionHostId)
  })
  return session
}

export function collectResolvedDescriptorSessions(
  descriptors: readonly LspServerDescriptor[],
  attempts: readonly PromiseSettledResult<LspManagedSession | null>[]
): LspManagedSession[] {
  const resolved: LspManagedSession[] = []
  let primaryError: unknown = null
  attempts.forEach((outcome, index) => {
    if (outcome.status === 'fulfilled') {
      if (outcome.value) {
        resolved.push(outcome.value)
      }
    } else if (descriptors[index].companionRole !== 'companion' && primaryError === null) {
      primaryError = outcome.reason
    }
  })
  if (resolved.length === 0 && primaryError !== null) {
    throw primaryError instanceof Error ? primaryError : new Error(String(primaryError))
  }
  return resolved
}

export function listMatchingPoolSnapshots(
  sessions: Iterable<LspManagedSession>,
  filter: {
    executionHostId?: string | null
    workspaceRoot?: string | null
    filePath?: string
  }
): LspSessionStatusSnapshot[] {
  return [...sessions]
    .filter(
      (session) =>
        session.lifecycleState !== 'stopped' && matchesSessionScopeFilter(session, filter)
    )
    .map((session) => session.snapshot())
}

export async function fanOutPoolRequests(params: {
  sessions: readonly LspManagedSession[]
  method: string
  lspParams: unknown
  documentUri?: string
  expectedServerStamps?: readonly LspExpectedServerDocumentStamp[]
  languageId?: string
  explicitServerId?: boolean
  executionHostId: string
  workspaceBoundary?: string
  signal?: AbortSignal
  timeoutMs?: number
  allowances: LspExternalDefinitionAllowanceStore
}): Promise<LspRequestResponseItem[]> {
  const targetSessions = params.explicitServerId
    ? params.sessions
    : params.sessions.filter((session) =>
        sessionSupportsLspRequestMethod(session.caps, params.method, params.languageId)
      )
  if (targetSessions.length === 0) {
    return []
  }
  const settled = await Promise.allSettled(
    targetSessions.map((session) =>
      executeStampFencedSessionRequest({
        documentUri: params.documentUri,
        expectedServerStamps: params.expectedServerStamps,
        sessionKey: session.sessionKey,
        serverId: session.descriptor.id,
        currentGeneration: () => session.currentServiceGeneration,
        matchesStamp: (uri, gen, stamp) => session.matchesExpectedDocumentStamp(uri, gen, stamp),
        invoke: () =>
          session.sendRequest(params.method, params.lspParams, {
            signal: params.signal,
            timeoutMs: params.timeoutMs
          })
      })
    )
  )
  if (params.signal?.aborted) {
    throw createAbortError(params.signal.reason)
  }
  return settled.map((outcome, idx) => {
    const session = targetSessions[idx]
    if (outcome.status === 'rejected') {
      return {
        serverId: session.descriptor.id,
        sessionKey: session.sessionKey,
        result: null,
        error: toJsonRpcErrorObject(outcome.reason)
      }
    }
    const externalDefinitions = params.allowances.mintForNavigationResponse({
      method: params.method,
      result: outcome.value,
      executionHostId: params.executionHostId,
      serverId: session.descriptor.id,
      workspaceBoundary: params.workspaceBoundary ?? session.projectRoot
    })
    return {
      serverId: session.descriptor.id,
      sessionKey: session.sessionKey,
      result: outcome.value,
      ...(externalDefinitions.length > 0 ? { externalDefinitions } : {})
    }
  })
}

export async function deliverWatchedFileChangesToPool(
  sessions: Iterable<LspManagedSession>,
  executionHostId: string,
  changes: readonly LspWatchedFileChange[]
): Promise<number> {
  if (changes.length === 0) {
    return 0
  }
  const hostId = normalizeLspExecutionHostKey(executionHostId)
  let delivered = 0
  for (const session of sessions) {
    if (
      session.executionHostId !== hostId ||
      (session.lifecycleState !== 'ready' && session.lifecycleState !== 'indexing')
    ) {
      continue
    }
    const specs = session.currentWatchedSpecs
    const byUri = new Map<string, 1 | 2 | 3>()
    for (const change of changes) {
      if (!matchesAnyWatchedFileSpec(change, session.projectRoot, specs)) {
        continue
      }
      const uri = hostPathToFileUri(change.filePath)
      const prev = byUri.get(uri)
      if (!prev) {
        byUri.set(uri, change.type)
        continue
      }
      const merged = mergeWatchedFileChangeType(prev, change.type)
      if (merged === null) {
        byUri.delete(uri)
      } else {
        byUri.set(uri, merged)
      }
    }
    if (byUri.size === 0) {
      continue
    }
    await session
      .sendNotification('workspace/didChangeWatchedFiles', {
        changes: [...byUri.entries()].map(([uri, type]) => ({ uri, type }))
      })
      .catch(() => undefined)
    delivered += 1
  }
  return delivered
}
