import {
  LspApplyWorkspaceEditParamsSchema,
  LspEnsureSessionParamsSchema,
  LspEventsSubscribeParamsSchema,
  LspNotifyParamsSchema,
  LspReadExternalDefinitionParamsSchema,
  LspReleaseClientLeasesParamsSchema,
  LspRequestParamsSchema,
  LspRestartSessionParamsSchema,
  LspStatusListParamsSchema,
  LspSyncDocumentParamsSchema,
  type LspSyncDocumentParams,
  type LspSyncDocumentResult
} from '../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { getRuntimeLspSupervisor } from '../../../lsp/runtime-lsp-supervisor-registry'
import { syncWorkspaceCustomLspForRoot } from '../../../lsp/descriptor-registry/runtime-custom-lsp-sync'
import { createAbortError } from '../../../lsp/jsonrpc-framing/jsonrpc-channel-protocol'
import { LspDocumentSyncQueue } from '../../../lsp/session-pool/lsp-session-document-tracker'
import { FORBIDDEN_CLIENT_LSP_METHODS } from '../../../lsp/session-pool/lsp-session-pool-types'
import {
  defineMethod,
  defineStreamingMethod,
  InvalidArgumentError,
  notShared,
  type RpcContext
} from '../../core'
import { bindStructuredAgentSessionStream } from '../structured-sessions/subscriptions/structured-agent-session-status-stream'
import {
  canonicalLspLeaseConnectionId,
  ensureLspClientLeaseCleanupRegistered,
  isLspConnectionStampRetired,
  type LspLeaseCleanupContext
} from './lsp-connection-lease-cleanup'
import { readAllowedExternalDefinitionFile } from './lsp-external-definition-read'
import {
  resolveLspWorkspaceScope,
  type ResolvedLspWorkspaceScope
} from './lsp-workspace-scope-resolution'

let lspEventsSubscriptionSeq = 0
const rpcDocumentSyncQueue = new LspDocumentSyncQueue()

function assertAllowedRpcLspMethod(method: string): void {
  if (FORBIDDEN_CLIENT_LSP_METHODS.has(method.trim())) {
    throw new InvalidArgumentError(
      `LSP method "${method}" cannot be called directly; use lifecycle RPCs or lsp.syncDocument`
    )
  }
}

async function resolveWorkspaceAndSyncCustomLsp(
  runtime: RpcContext['runtime'],
  params: { worktree?: string; folderPath?: string; filePath?: string }
) {
  const scope = await resolveLspWorkspaceScope(runtime, params, { requireWorkspace: true })
  await syncWorkspaceCustomLspForRoot(runtime, scope.workspaceRoot, scope.repoId)
  return scope
}

export async function executeLspSyncDocumentRpc<TRuntime extends LspLeaseCleanupContext['runtime']>(
  params: LspSyncDocumentParams,
  ctx: { connectionId?: string; runtime: TRuntime; signal?: AbortSignal },
  resolveScope: (p: LspSyncDocumentParams) => Promise<ResolvedLspWorkspaceScope>
): Promise<LspSyncDocumentResult> {
  const { runtime, signal } = ctx
  const connectionStamp =
    params.syncKind === 'open' || params.syncKind === 'change' || params.syncKind === 'await'
      ? ensureLspClientLeaseCleanupRegistered(ctx)
      : null
  if (signal?.aborted || isLspConnectionStampRetired(runtime, connectionStamp)) {
    throw createAbortError(signal?.reason)
  }
  const baseConnectionId = canonicalLspLeaseConnectionId(ctx.connectionId)
  const clientId = params.clientInstanceId
    ? `${baseConnectionId}\0${params.clientInstanceId}`
    : baseConnectionId
  if (params.syncKind === 'await') {
    const supervisor = getRuntimeLspSupervisor(runtime)
    const arrivalSeq = supervisor.issueDocumentSyncAwaitSeq()
    const scope = await resolveScope(params)
    if (signal?.aborted || isLspConnectionStampRetired(runtime, connectionStamp)) {
      throw createAbortError(signal?.reason)
    }
    return supervisor.awaitDocumentSync({
      ...params,
      clientId,
      arrivalSeq,
      executionHostId: scope.executionHostId,
      workspaceBoundary: scope.workspaceRoot,
      signal
    })
  }
  const scopeKey = `${params.worktree ?? params.folderPath ?? ''}\0${params.documentUri}`
  const admitted = await rpcDocumentSyncQueue.enqueue(scopeKey, async () => {
    if (signal?.aborted || isLspConnectionStampRetired(runtime, connectionStamp)) {
      throw createAbortError(signal?.reason)
    }
    const scope = await resolveScope(params)
    if (signal?.aborted || isLspConnectionStampRetired(runtime, connectionStamp)) {
      throw createAbortError(signal?.reason)
    }
    return getRuntimeLspSupervisor(runtime).admitDocumentSync({
      ...params,
      clientId,
      executionHostId: scope.executionHostId,
      workspaceBoundary: scope.workspaceRoot,
      signal
    })
  })
  return admitted.complete()
}

export const LSP_METHODS = [
  defineMethod({
    name: 'lsp.ensureSession',
    ...notShared('workspace'),
    params: LspEnsureSessionParamsSchema,
    handler: async (params, { runtime, signal }) => {
      const scope = await resolveWorkspaceAndSyncCustomLsp(runtime, params)
      return getRuntimeLspSupervisor(runtime).ensureSession({
        ...params,
        executionHostId: scope.executionHostId,
        workspaceBoundary: scope.workspaceRoot,
        signal
      })
    }
  }),
  defineMethod({
    name: 'lsp.syncDocument',
    ...notShared('workspace'),
    params: LspSyncDocumentParamsSchema,
    handler: (params, ctx) =>
      executeLspSyncDocumentRpc(params, ctx, (p) =>
        resolveWorkspaceAndSyncCustomLsp(ctx.runtime, p)
      )
  }),
  defineMethod({
    name: 'lsp.releaseClientLeases',
    ...notShared('workspace'),
    params: LspReleaseClientLeasesParamsSchema,
    handler: async (params, ctx) => {
      const baseConnectionId = canonicalLspLeaseConnectionId(ctx.connectionId)
      await getRuntimeLspSupervisor(ctx.runtime).releaseClientLeases(
        `${baseConnectionId}\0${params.clientInstanceId}`
      )
      return { released: true as const }
    }
  }),
  defineMethod({
    name: 'lsp.request',
    ...notShared('workspace'),
    params: LspRequestParamsSchema,
    handler: async (params, { runtime, signal }) => {
      assertAllowedRpcLspMethod(params.method)
      const scope = await resolveWorkspaceAndSyncCustomLsp(runtime, params)
      return getRuntimeLspSupervisor(runtime).request({
        ...params,
        executionHostId: scope.executionHostId,
        workspaceBoundary: scope.workspaceRoot,
        signal
      })
    }
  }),
  defineMethod({
    name: 'lsp.notify',
    ...notShared('workspace'),
    params: LspNotifyParamsSchema,
    handler: async (params, { runtime, signal }) => {
      assertAllowedRpcLspMethod(params.method)
      const scope = await resolveWorkspaceAndSyncCustomLsp(runtime, params)
      return getRuntimeLspSupervisor(runtime).notify({
        ...params,
        executionHostId: scope.executionHostId,
        workspaceBoundary: scope.workspaceRoot,
        signal
      })
    }
  }),
  defineMethod({
    name: 'lsp.applyWorkspaceEdit',
    ...notShared('workspace'),
    params: LspApplyWorkspaceEditParamsSchema,
    handler: async (params, { runtime }) => {
      const scope = await resolveLspWorkspaceScope(runtime, params, { requireWorkspace: true })
      return getRuntimeLspSupervisor(runtime).applyWorkspaceEdit({
        ...params,
        ...(scope.workspaceRoot ? { worktree: scope.workspaceRoot } : {}),
        workspaceBoundary: scope.workspaceRoot ?? undefined,
        executionHostId: scope.executionHostId
      })
    }
  }),
  defineMethod({
    name: 'lsp.restartSession',
    ...notShared('workspace'),
    params: LspRestartSessionParamsSchema,
    handler: async (params, { runtime, signal }) => {
      const scope = await resolveLspWorkspaceScope(runtime, params, { requireWorkspace: false })
      return getRuntimeLspSupervisor(runtime).restartSession({
        ...params,
        executionHostId: scope.executionHostId,
        workspaceBoundary: scope.workspaceRoot,
        signal
      })
    }
  }),
  defineMethod({
    name: 'lsp.statusList',
    ...notShared('workspace'),
    params: LspStatusListParamsSchema,
    handler: async (params, { runtime }) => {
      const scope = await resolveLspWorkspaceScope(runtime, params, { requireWorkspace: false })
      return getRuntimeLspSupervisor(runtime).statusList({
        ...params,
        executionHostId: scope.executionHostId,
        workspaceBoundary: scope.workspaceRoot
      })
    }
  }),
  defineMethod({
    name: 'lsp.readExternalDefinition',
    ...notShared('workspace'),
    params: LspReadExternalDefinitionParamsSchema,
    handler: async (params, { runtime }) => {
      const scope = await resolveLspWorkspaceScope(runtime, params, { requireWorkspace: false })
      const supervisor = getRuntimeLspSupervisor(runtime)
      return readAllowedExternalDefinitionFile({
        filePath: params.filePath,
        allowanceToken: params.allowanceToken,
        executionHostId: scope.executionHostId,
        verifyAllowance: (args) => supervisor.verifyExternalDefinitionAllowance(args)
      })
    }
  }),
  defineStreamingMethod({
    name: 'lsp.events',
    ...notShared('workspace'),
    params: LspEventsSubscribeParamsSchema,
    handler: async (params, ctx, emit) => {
      if (ctx.signal?.aborted) {
        return
      }
      const scope = await resolveLspWorkspaceScope(ctx.runtime, params ?? {}, {
        requireWorkspace: false
      })
      if (ctx.signal?.aborted) {
        return
      }
      const supervisor = getRuntimeLspSupervisor(ctx.runtime)
      const seq = ++lspEventsSubscriptionSeq
      const frame = ctx.requestId ? `:${ctx.requestId}` : ''
      const subscriptionId = `lsp.events:${ctx.connectionId ?? 'inproc'}${frame}:${seq}`

      await new Promise<void>((resolve) => {
        let unsubscribe = (): void => {}
        const stream = bindStructuredAgentSessionStream(ctx, subscriptionId, () => {
          unsubscribe()
          resolve()
        })
        if (stream.isClosed()) {
          return
        }
        unsubscribe = supervisor.subscribeEvents(
          (event) => {
            if (!stream.isClosed()) {
              emit(event)
            }
          },
          {
            executionHostId: scope.executionHostId,
            ...(scope.workspaceRoot ? { workspaceRoot: scope.workspaceRoot } : {})
          }
        )
        if (stream.isClosed()) {
          unsubscribe()
          return
        }
        for (const snapshotEvent of supervisor.getReconnectSnapshotEvents({
          executionHostId: scope.executionHostId,
          ...(scope.workspaceRoot ? { workspaceRoot: scope.workspaceRoot } : {})
        })) {
          if (stream.isClosed()) {
            break
          }
          emit(snapshotEvent)
        }
      })
    }
  })
] as const
