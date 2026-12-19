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
  LspSyncDocumentParamsSchema
} from '../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { getRuntimeLspSupervisor } from '../../../lsp/runtime-lsp-supervisor-registry'
import { syncWorkspaceCustomLspForRoot } from '../../../lsp/descriptor-registry/runtime-custom-lsp-sync'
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
import { readAllowedExternalDefinitionFile } from './lsp-external-definition-read'
import { resolveLspWorkspaceScope } from './lsp-workspace-scope-resolution'

let lspEventsSubscriptionSeq = 0
const rpcDocumentSyncQueue = new LspDocumentSyncQueue()
const registeredClientLeaseCleanups = new WeakMap<object, Set<string>>()

function ensureClientLeaseCleanupRegistered(ctx: RpcContext): void {
  const connectionId = ctx.connectionId?.trim()
  if (!connectionId) {
    return
  }
  let tracked = registeredClientLeaseCleanups.get(ctx.runtime)
  if (!tracked) {
    tracked = new Set<string>()
    registeredClientLeaseCleanups.set(ctx.runtime, tracked)
  }
  if (tracked.has(connectionId)) {
    return
  }
  tracked.add(connectionId)
  const cleanupId = `lsp.client-leases:${connectionId}`
  const onDisconnect = (): void => {
    tracked?.delete(connectionId)
    void getRuntimeLspSupervisor(ctx.runtime).releaseClientLeases(connectionId)
  }
  if (typeof ctx.runtime.registerOwnedSubscriptionCleanup === 'function') {
    ctx.runtime.registerOwnedSubscriptionCleanup(cleanupId, onDisconnect, connectionId)
  } else if (typeof ctx.runtime.registerSubscriptionCleanup === 'function') {
    ctx.runtime.registerSubscriptionCleanup(cleanupId, onDisconnect, connectionId)
  }
}

function assertAllowedRpcLspMethod(method: string): void {
  if (FORBIDDEN_CLIENT_LSP_METHODS.has(method.trim())) {
    throw new InvalidArgumentError(
      `LSP method "${method}" cannot be called directly; use lifecycle RPCs or lsp.syncDocument`
    )
  }
}

export const LSP_METHODS = [
  defineMethod({
    name: 'lsp.ensureSession',
    ...notShared('workspace'),
    params: LspEnsureSessionParamsSchema,
    handler: async (params, { runtime, signal }) => {
      const scope = await resolveLspWorkspaceScope(runtime, params, { requireWorkspace: true })
      await syncWorkspaceCustomLspForRoot(runtime, scope.workspaceRoot, scope.repoId)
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
    handler: (params, ctx) => {
      const { runtime, signal } = ctx
      if (params.syncKind === 'open' || params.syncKind === 'change') {
        ensureClientLeaseCleanupRegistered(ctx)
      }
      const baseConnectionId = ctx.connectionId ?? 'inproc'
      const clientId = params.clientInstanceId
        ? `${baseConnectionId}\0${params.clientInstanceId}`
        : baseConnectionId
      const scopeKey = `${params.worktree ?? params.folderPath ?? ''}\0${params.documentUri}`
      return rpcDocumentSyncQueue.enqueue(scopeKey, async () => {
        const scope = await resolveLspWorkspaceScope(runtime, params, { requireWorkspace: true })
        await syncWorkspaceCustomLspForRoot(runtime, scope.workspaceRoot, scope.repoId)
        return getRuntimeLspSupervisor(runtime).syncDocument({
          ...params,
          clientId,
          executionHostId: scope.executionHostId,
          workspaceBoundary: scope.workspaceRoot,
          signal
        })
      })
    }
  }),
  defineMethod({
    name: 'lsp.releaseClientLeases',
    ...notShared('workspace'),
    params: LspReleaseClientLeasesParamsSchema,
    handler: async (params, ctx) => {
      const baseConnectionId = ctx.connectionId ?? 'inproc'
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
      const scope = await resolveLspWorkspaceScope(runtime, params, { requireWorkspace: true })
      await syncWorkspaceCustomLspForRoot(runtime, scope.workspaceRoot, scope.repoId)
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
      const scope = await resolveLspWorkspaceScope(runtime, params, { requireWorkspace: true })
      await syncWorkspaceCustomLspForRoot(runtime, scope.workspaceRoot, scope.repoId)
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
