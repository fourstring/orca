import type * as Monaco from 'monaco-editor'
import type { LspRequestResponseItem } from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  sessionSupportsLspRequestMethod,
  type LspAwaitDocumentReadyResult,
  type LspDocumentSyncSnapshot,
  type LspReadyDocumentSession,
  type LspRuntimeClient
} from '../../../../runtime/lsp/lsp-runtime-client'
import { isHostIdentityFenceCurrent } from '../../../../runtime/rpc/environment-revisions/host-identity-fence'
import type {
  LspModelContext,
  LspExternalDefinitionAllowanceCache
} from './lsp-model-context-store'
import { isAbortOrCancelError, isIgnorableLspError } from './lsp-monaco-protocol-codec'

export type LspDocumentRequestClient = Pick<
  LspRuntimeClient,
  | 'request'
  | 'getOpenDocumentGeneration'
  | 'getDocumentSyncSnapshot'
  | 'getSessionsForScope'
  | 'awaitDocumentReady'
  | 'supportsPersistentControlLeases'
>

export type LspValidatedResponse = LspRequestResponseItem & {
  isCurrent: () => boolean
  isSameSession: () => boolean
}

type DocumentRequestOutcome =
  | { status: 'ok'; responses: LspValidatedResponse[] }
  | Exclude<LspAwaitDocumentReadyResult, { status: 'ready' }>
  | { status: 'cancelled' | 'unavailable' | 'error' }

const uncancelled: Monaco.CancellationToken = {
  isCancellationRequested: false,
  onCancellationRequested: () => ({ dispose() {} })
}

function stillLive(state: string, readyOnly = false): boolean {
  return state === 'ready' || (!readyOnly && state === 'indexing')
}

function sessionGuard(
  client: LspDocumentRequestClient,
  context: LspModelContext,
  ready: Extract<LspAwaitDocumentReadyResult, { status: 'ready' }>,
  target: LspReadyDocumentSession
): () => boolean {
  const lifetime = context.requestSignal
  return () => {
    const snapshot = currentDocumentSnapshot(client, context)
    return (
      !lifetime?.aborted &&
      isHostIdentityFenceCurrent(ready.fence) &&
      snapshot?.leaseGeneration === ready.leaseGeneration &&
      snapshot.servers.some(
        (server) =>
          server.sessionKey === target.sessionKey &&
          server.serverId === target.serverId &&
          server.serviceGeneration === target.serviceGeneration &&
          stillLive(server.state) &&
          (server.restartCount === undefined || server.restartCount === target.session.restartCount)
      )
    )
  }
}

export function currentDocumentSnapshot(
  client: LspDocumentRequestClient,
  context: LspModelContext
): LspDocumentSyncSnapshot | null {
  const { route, documentUri } = context
  const snapshot = client.getDocumentSyncSnapshot(route, documentUri)
  if (
    !snapshot ||
    snapshot.hostRecovering ||
    context.requestSignal?.aborted ||
    !isHostIdentityFenceCurrent(snapshot.fence) ||
    client.supportsPersistentControlLeases?.(route) === false ||
    client.getOpenDocumentGeneration(route, documentUri) !== snapshot.leaseGeneration ||
    (context.getLeaseGeneration && context.getLeaseGeneration() !== snapshot.leaseGeneration) ||
    (context.getSyncedVersion && context.getSyncedVersion() !== snapshot.targetVersion) ||
    context.isCurrentProjection?.() === false
  ) {
    return null
  }
  return snapshot
}

export async function requestReadyLspDocument(
  client: LspDocumentRequestClient,
  context: LspModelContext,
  method: string,
  lspParams: unknown,
  options: {
    token?: Monaco.CancellationToken
    signal?: AbortSignal
    serverId?: string
    allowanceCache?: LspExternalDefinitionAllowanceCache
    timeoutMs?: number
    immediateExact?: boolean
    isCurrent?: () => boolean
  } = {}
): Promise<DocumentRequestOutcome> {
  const { route, documentUri, filePath, languageId } = context
  const { token, serverId } = options
  const signal =
    context.requestSignal && options.signal
      ? AbortSignal.any([context.requestSignal, options.signal])
      : (context.requestSignal ?? options.signal)
  const cancelled = (): boolean =>
    !!(
      signal?.aborted ||
      token?.isCancellationRequested ||
      options.isCurrent?.() === false ||
      context.isCurrentProjection?.() === false
    )
  try {
    if (cancelled()) {
      return { status: 'cancelled' }
    }
    if (
      client.supportsPersistentControlLeases?.(route) === false ||
      context.canServeMethod?.(method) === false
    ) {
      return { status: 'unavailable' }
    }
    const admitted = context.beforeDispatchRequest?.(method, token ?? uncancelled) ?? true
    if (!(typeof admitted === 'boolean' ? admitted : await admitted) || cancelled()) {
      return { status: 'cancelled' }
    }
    const scope = {
      ...(context.worktree ? { worktree: context.worktree } : {}),
      ...(context.folderPath ? { folderPath: context.folderPath } : {}),
      filePath,
      languageId,
      documentUri,
      method,
      ...(serverId ? { serverId } : {}),
      ...(context.isShadowDocument ? { isShadowDocument: true } : {})
    }
    const immediate = options.immediateExact ? new AbortController() : null
    const waiting = client.awaitDocumentReady({
      ...scope,
      route,
      token,
      signal: immediate?.signal ?? signal,
      requireReadyState: options.immediateExact,
      expectedLeaseGeneration:
        context.getLeaseGeneration?.() ?? client.getOpenDocumentGeneration(route, documentUri),
      expectedVersion: context.getSyncedVersion?.(),
      timeoutMs: options.timeoutMs
    })
    immediate?.abort()
    const ready = await waiting
    if (ready.status !== 'ready') {
      return ready
    }
    const current = (target: LspReadyDocumentSession): boolean => {
      if (
        cancelled() ||
        !isHostIdentityFenceCurrent(ready.fence) ||
        context.canServeMethod?.(method) === false
      ) {
        return false
      }
      const snapshot = currentDocumentSnapshot(client, context)
      if (
        snapshot?.leaseGeneration !== ready.leaseGeneration ||
        snapshot.targetVersion !== ready.version ||
        !snapshot.servers.some(
          (server) =>
            server.synced &&
            server.confirmedVersion === ready.version &&
            server.serverId === target.serverId &&
            server.sessionKey === target.sessionKey &&
            server.serviceGeneration === target.serviceGeneration &&
            (server.restartCount === undefined ||
              server.restartCount === target.session.restartCount) &&
            stillLive(server.state, options.immediateExact)
        )
      ) {
        return false
      }
      return client
        .getSessionsForScope({
          route,
          filePath,
          languageId,
          serverId: target.serverId,
          skipProjectRootContainment: context.isShadowDocument
        })
        .some(
          (session) =>
            session.sessionKey === target.sessionKey &&
            session.serverId === target.serverId &&
            stillLive(session.state, options.immediateExact) &&
            (target.session.restartCount === undefined ||
              session.restartCount === target.session.restartCount) &&
            (session.serviceGeneration ?? target.serviceGeneration) === target.serviceGeneration &&
            sessionSupportsLspRequestMethod(session, method, languageId)
        )
    }
    const targets = ready.readySessions.filter(
      (target) =>
        (!serverId || target.serverId === serverId) &&
        (!options.immediateExact ||
          (target.state === 'ready' && target.precision === 'exact-content')) &&
        current(target)
    )
    if (!targets.length) {
      return { status: 'unavailable' }
    }
    const result = await client.request(
      route,
      {
        ...scope,
        lspParams,
        ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {})
      },
      {
        token,
        signal,
        timeoutMs: options.timeoutMs ?? 15_000,
        ...(!serverId
          ? { targetServerIds: [...new Set(targets.map((target) => target.serverId))] }
          : {})
      }
    )
    const responses: LspValidatedResponse[] = []
    let failure: 'error' | 'cancelled' | undefined
    for (const item of result.responses) {
      const target = targets.find(
        (candidate) =>
          candidate.serverId === item.serverId && candidate.sessionKey === item.sessionKey
      )
      if (!target || !current(target)) {
        failure ??= 'cancelled'
        continue
      }
      if (item.error) {
        failure = isIgnorableLspError(item.error) ? 'cancelled' : 'error'
        continue
      }
      if (item.externalDefinitions?.length) {
        options.allowanceCache?.recordAllowances(item.externalDefinitions, route, ready.fence)
      }
      responses.push({
        ...item,
        isCurrent: () => current(target),
        isSameSession: sessionGuard(client, context, ready, target)
      })
    }
    if (!responses.length) {
      return { status: failure ?? (cancelled() ? 'cancelled' : 'unavailable') }
    }
    return { status: 'ok', responses }
  } catch (error) {
    return { status: cancelled() || isAbortOrCancelError(error) ? 'cancelled' : 'error' }
  }
}
