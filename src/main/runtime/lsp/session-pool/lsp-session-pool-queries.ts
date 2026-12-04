import path from 'node:path'
import type { LspServerDescriptor } from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import type {
  LspRequestResponseItem,
  LspSessionStatusSnapshot
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { matchesAnyWatchedFileSpec } from '../file-watching/lsp-watched-file-matcher'
import {
  isWindowsStylePath,
  normalizeHostFilesystemPath
} from '../descriptor-registry/lsp-project-root-resolver'
import { createAbortError, toJsonRpcErrorObject } from '../jsonrpc-framing/jsonrpc-channel-protocol'
import { hostPathToFileUri } from '../process-launch/wsl-lsp-uri-translator'
import type { LspExternalDefinitionAllowanceStore } from './lsp-external-definition-allowance-store'
import { LspManagedSession } from './lsp-managed-session'
import {
  awaitWithAbort,
  matchesSessionScopeFilter,
  normalizeLspExecutionHostKey,
  type LspSessionPoolSettings,
  type LspWatchedFileChange,
  type LspWorkspaceTrustEvaluation,
  type LspWorkspaceTrustEvaluator
} from './lsp-session-pool-types'

export async function evaluateWorkspaceTrustForDocument(params: {
  evaluator: LspWorkspaceTrustEvaluator | null
  executionHostId: string
  workspaceRoot: string | null
  filePath: string
  signal?: AbortSignal
}): Promise<boolean | undefined> {
  if (!params.evaluator) {
    return undefined
  }
  const normalizedFile = normalizeHostFilesystemPath(params.filePath)
  const pathApi = isWindowsStylePath(normalizedFile) ? path.win32 : path.posix
  const probeRoot = params.workspaceRoot
    ? normalizeHostFilesystemPath(params.workspaceRoot)
    : pathApi.dirname(normalizedFile)
  const verdict = await awaitWithAbort(
    Promise.resolve(
      params.evaluator({ executionHostId: params.executionHostId, projectRoot: probeRoot })
    ),
    params.signal
  )
  return verdict.trusted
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
  descriptor: LspServerDescriptor
  trust: LspWorkspaceTrustEvaluation
  settings: LspSessionPoolSettings
  allSessions: () => Iterable<LspManagedSession>
  onIdleExpired: (session: LspManagedSession) => void
}): LspManagedSession {
  const { sessionKey, executionHostId, projectRoot, descriptor, trust, settings } = params
  const session: LspManagedSession = new LspManagedSession({
    sessionKey,
    executionHostId,
    projectRoot,
    workspaceBoundary: params.workspaceBoundary ?? projectRoot,
    descriptor,
    trustedWorkspace: trust.trusted,
    disallowedArgs: trust.disallowedArgs,
    spawner: settings.spawner,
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
    .filter((session) => matchesSessionScopeFilter(session, filter))
    .map((session) => session.snapshot())
}

export async function restartMatchingPoolSessions(
  sessions: Iterable<LspManagedSession>,
  filter: {
    executionHostId?: string | null
    workspaceRoot?: string | null
    sessionKey?: string
    serverId?: string
  },
  signal?: AbortSignal
): Promise<LspSessionStatusSnapshot[]> {
  const matching = [...sessions].filter((session) => matchesSessionScopeFilter(session, filter))
  const outcomes = await Promise.allSettled(
    matching.map((session) => session.restartManual(signal))
  )
  if (signal?.aborted) {
    throw createAbortError(signal.reason)
  }
  const snapshots: LspSessionStatusSnapshot[] = []
  for (const outcome of outcomes) {
    if (outcome.status === 'fulfilled') {
      snapshots.push(outcome.value)
    }
  }
  return snapshots
}

export async function fanOutPoolRequests(params: {
  sessions: readonly LspManagedSession[]
  method: string
  lspParams: unknown
  executionHostId: string
  workspaceBoundary?: string
  signal?: AbortSignal
  timeoutMs?: number
  allowances: LspExternalDefinitionAllowanceStore
}): Promise<LspRequestResponseItem[]> {
  const settled = await Promise.allSettled(
    params.sessions.map((session) =>
      session.sendRequest(params.method, params.lspParams, {
        signal: params.signal,
        timeoutMs: params.timeoutMs
      })
    )
  )
  if (params.signal?.aborted) {
    throw createAbortError(params.signal.reason)
  }
  return settled.map((outcome, idx) => {
    const session = params.sessions[idx]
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
    const relevant = changes.filter((change) =>
      matchesAnyWatchedFileSpec(change, session.projectRoot, specs)
    )
    if (relevant.length === 0) {
      continue
    }
    await session
      .sendNotification('workspace/didChangeWatchedFiles', {
        changes: relevant.map((item) => ({
          uri: hostPathToFileUri(item.filePath),
          type: item.type
        }))
      })
      .catch(() => undefined)
    delivered += 1
  }
  return delivered
}
